#!/usr/bin/env node
// Owner-accepted Sol finding (sol-accept-lib.mjs; Mason, 2026-11-10). Proves the two
// things the gate promises: an `accept <code>` reply covers only its named finding of
// its exact Sol run and head, and a stale, reused or misdirected code is refused.
//
// Run: node .claude/hooks/sol-accept-lib.test.mjs

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tempDir } from "../../scripts/lib/test-temp-dir.mjs";
import { buildCarryForwardProof } from "../../scripts/write-codex-push-proof.mjs";
import { carriedSolProof, proofValid } from "./codex-push-lib.mjs";
import {
  assertReplyAlone,
  assertSkipShown,
  assertApprovalShown,
  buildApprovalPayload,
  ownerApprovalSummary,
  recordReplyApproval,
  resolvePlainReply,
  writeApprovalRequest,
} from "./owner-approval-lib.mjs";
import {
  acceptAttemptIn,
  acceptFromReply,
  blockersRecordProblem,
  buildBlockersRecord,
  buildSolAcceptPayload,
  collectAcceptances,
  decisionLogEntry,
  findingLocation,
  gateFilesIn,
  packageVersionOnlyChange,
  insertDecisionEntry,
  parseSolFindings,
  reasonProblem,
  textHash,
  solAcceptFileName,
  verifySolAcceptance,
  OWNER_SOL_SKIP_PURPOSE,
  SKIP_REASON,
  buildSolSkipPayload,
  readSkipReceipts,
  skipDeadlineMs,
  skipFromReply,
  skipSelection,
  verifySolSkip,
  ownerAcceptedForPr,
} from "./sol-accept-lib.mjs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const H1 = "a".repeat(40);
const H2 = "b".repeat(40);
const BASE = "c".repeat(40);
const SESSION = "session-1234abcd";
const NOW = Date.now();
const iso = (ms) => new Date(ms).toISOString();

// ── parsing Sol's numbered findings ─────────────────────────────────────────
const solOut = [
  "Findings:",
  "1. HIGH src/pages/Sales.tsx:40 — a sale before switch-on skips the registration check.",
  "2. BLOCKER supabase/migrations/x.sql:12 — missing grant.",
  "3. MED something minor.",
  "",
  "SOL_FINDING 1 HIGH: src/pages/Sales.tsx:40 - a sale before switch-on skips the registration check",
  "- **SOL_FINDING 2 BLOCKER: supabase/migrations/x.sql:12 - missing grant**",
  "SOL_FINDING_COUNT: 2",
  "",
  "CODEX_PROOF_VERDICT: BLOCKERS",
].join("\n");
const parsed = parseSolFindings(solOut);
assert.deepEqual(parsed.findings.map((f) => [f.n, f.severity]), [[1, "HIGH"], [2, "BLOCKER"]], "parse: BLOCKER/HIGH lines in order");
assert.match(parseSolFindings("SOL_FINDING 2 HIGH: x\nSOL_FINDING 1 HIGH: y").problem, /do not run 1\.\.2/, "parse: numbers out of order refused");
assert.match(parseSolFindings("SOL_FINDING 1 HIGH: x\nSOL_FINDING 1 HIGH: y").problem, /do not run/, "parse: a repeated number refused");
assert.match(parseSolFindings("SOL_FINDING 1 MED: x").problem, /not in the required form/, "parse: a MED line is malformed, never silently dropped");
assert.match(parseSolFindings("SOL_FINDING 1 HIGH: a\nSOL_FINDING_COUNT 2").problem, /does not match its 1/, "parse: Sol said 2 but listed 1, refused");
assert.match(parseSolFindings("SOL_FINDING 1 HIGH: a").problem, /missing/, "parse: no count line, refused");
assert.match(parseSolFindings("SOL_FINDING 1 HIGH: a b\nSOL_FINDING_COUNT 1").problem, /line break|not in the required form/, "parse: a Unicode line break refused at parse time");
assert.equal(parsed.findings[1].text, "supabase/migrations/x.sql:12 - missing grant", "parse: a bulleted, bold line is read");
assert.match(parseSolFindings("no findings here").problem, /no SOL_FINDING lines/, "parse: none listed refused");
assert.match(parseSolFindings(`SOL_FINDING 1 HIGH: ${"x".repeat(401)}`).problem, /longer than 400/, "parse: an over-long line refused");

const record = buildBlockersRecord({ headSha: H1, baseSha: BASE, findings: parsed.findings, timestamp: iso(NOW - 60 * 60 * 1000) });
assert.equal(blockersRecordProblem(record, { headSha: H1, nowMs: NOW }), null, "record: valid for its own head");
assert.match(blockersRecordProblem(record, { headSha: H2, nowMs: NOW }), /different head/, "record: refused for another head");
assert.match(blockersRecordProblem(record, { headSha: H1, nowMs: NOW + 24 * 60 * 60 * 1000 }), /older than 24 hours/, "record: stale after 24 hours");
assert.match(blockersRecordProblem({ ...record, model: "gpt-6-luna" }, { headSha: H1, nowMs: NOW }), /not from gpt-6.2-sol/, "record: only a Sol run counts");

// ── Mason's reply ───────────────────────────────────────────────────────────
assert.deepEqual(acceptFromReply("accept 123456 we never sell before switch-on"), { code: "123456", reason: "we never sell before switch-on" });
assert.deepEqual(acceptFromReply("Accept 123456: fine."), { code: "123456", reason: "fine." }, "reply: phone capital and a colon");
assert.deepEqual(acceptFromReply("accept 123456"), { code: "123456", reason: "" }, "reply: no reason is read, then refused by the hook");
assert.equal(acceptFromReply("accept 1234567 x"), null, "reply: seven digits is not a code");
assert.equal(acceptFromReply("please accept 123456 ok"), null, "reply: must be the whole message");
assert.equal(acceptFromReply("accept 123456 ok\nand also merge it"), null, "reply: one line only");
assert.equal(acceptFromReply(`accept 123456 ${"x ".repeat(200)}`).reason.length > 300, true, "reply: a long reason is kept whole, then refused, never cut");
assert.equal(reasonProblem("we never sell before switch-on"), null, "reason: an ordinary reason passes");
for (const [bad, why] of [["ok", /two words/], ["costs $5 each", /money/], ["call 555-123-4567 now", /phone/], ["mail a@b.com please", /email/],
  ["see #1234 too", /#numbers/], ["a <!-- b", /markup/], ["a‮b c", /markup/], ["x ".repeat(160), /under 300/]]) {
  assert.match(reasonProblem(bad), why, "reason: refused " + why);
}
assert.equal(acceptAttemptIn("hi\naccept 123456 ok"), "accept 123456 ok", "reply: a buried accept line is reported, not silent");

// ── request → reply → acceptance file ───────────────────────────────────────
const root = tempDir("crx-sol-accept-");
const stateDir = path.join(root, ".claude", "session-state");
mkdirSync(stateDir, { recursive: true });
const dirs = [stateDir];
let codeSeq = 100000;
function request(n, { rec = record, sessionId = SESSION, issuedAt = NOW - 1000, code = String(codeSeq++) } = {}) {
  writeApprovalRequest(stateDir, buildSolAcceptPayload({
    record: rec, n, pullRequest: 1688, issuedAt: iso(issuedAt), expiresAt: iso(issuedAt + 24 * 60 * 60 * 1000),
    nonce: `nonce${code}`, code, sessionId,
  }));
  return code;
}
// His reply as Claude Code writes it, so the verifier can read it back (assertReplyAlone).
function markFor(reply) {
  const dir = path.join(root, `t-${codeSeq++}`);
  mkdirSync(dir, { recursive: true });
  const transcript = path.join(dir, `${SESSION}.jsonl`);
  writeFileSync(transcript, `${JSON.stringify({ type: "user", message: { role: "user", content: reply } })}\n`);
  return () => ({ transcript, from: 0, written: true, words: reply.trim() });
}
// The agent's summary as its last message, then his reply, in this session's transcript.
function skipMarkFor(shown, reply) {
  const dir = path.join(root, `t-${codeSeq++}`);
  mkdirSync(dir, { recursive: true });
  const transcript = path.join(dir, `${SESSION}.jsonl`);
  writeFileSync(transcript, `${[
    { type: "user", message: { role: "user", content: "fix it" } },
    { type: "assistant", message: { id: `m${codeSeq++}`, role: "assistant", content: [{ type: "text", text: shown }] } },
    { type: "user", message: { role: "user", content: reply } },
  ].map((o) => JSON.stringify(o)).join("\n")}\n`);
  const from = readFileSync(transcript).length;
  // The agent's answer after his reply, as in a real conversation by the time of the proof.
  writeFileSync(transcript, `${JSON.stringify({ type: "assistant", message: { id: `m${codeSeq++}`, role: "assistant", content: [{ type: "text", text: "Noted." }] } })}\n`, { flag: "a" });
  return () => ({ transcript, from, written: true, words: reply.trim() });
}
function reply(text, { sessionId = SESSION, now = NOW } = {}) {
  const a = acceptFromReply(text);
  return recordReplyApproval({
    code: a ? a.code : text.match(/\d{6}/)[0], dirs, reply: text, sessionId, now, readMark: markFor(text),
    ...(a ? { form: "accept", reason: a.reason } : {}),
  });
}
const readAcceptance = (head, n) => { try { return JSON.parse(readFileSync(path.join(stateDir, solAcceptFileName(head, n)), "utf8")); } catch { return null; } };

const c1 = request(1);
assert.equal(resolvePlainReply({ dirs, sessionId: SESSION, readShown: () => "" }).silent, true, "a plain 'I approve' never answers a Sol-finding request");
assert.match(reply(`approve ${c1}`).reason, /is a Sol finding; accept it with/, "an `approve <code>` reply never accepts a finding");
assert.match(reply(`accept ${c1}`).reason, /at least two words/, "accept without a reason is refused");
assert.match(reply(`accept ${c1} it costs $40 only`).reason, /money/, "a reason with a money amount is refused (the log is public)");
assert.match(reply(`accept ${c1} fine by me`, { now: NOW + 25 * 60 * 60 * 1000 }).reason, /expired/, "a stale request is refused");
// None of those refusals used the code up.
const ok1 = reply(`accept ${c1} we never sell before switch-on`);
assert.equal(ok1.ok, true, `accept with a reason records it (${ok1.reason})`);
assert.equal(ok1.kind, "sol-accept");
assert.equal(readAcceptance(H1, 1).reason, "we never sell before switch-on", "the acceptance keeps his reason");
assert.equal(existsSync(path.join(stateDir, solAcceptFileName(H1, 2))), false, "accepting finding 1 writes nothing for finding 2");

// Reused code: refused at the reply, and no new request may draw it again.
assert.match(reply(`accept ${c1} again`).reason, /no pending approval request has the code/, "a used code is refused");
assert.throws(() => request(2, { code: c1 }), (e) => e.code === "EEXIST", "a used code can never be issued again");

// A migration request is never answered by `accept`.
const migCode = String(codeSeq++);
writeApprovalRequest(stateDir, buildApprovalPayload({
  project: "p", migration: "20261110000000_x", queryHash: "f".repeat(64), pullRequest: 1688, prHead: H1,
  categories: [{ category: "deletes-data", reason: "DELETE" }], issuedAt: iso(NOW - 1000), expiresAt: iso(NOW + 60_000),
  nonce: "migNonce", code: migCode, sessionId: SESSION,
}));
assert.match(reply(`accept ${migCode} looks fine`).reason, /not a Sol finding/, "accept never approves a migration");

// ── the acceptance covers only its finding, head and Sol run ────────────────
const a1 = readAcceptance(H1, 1);
assert.equal(verifySolAcceptance({ approval: a1, record, n: 1, checkReply: assertReplyAlone }).ok, true, "verify: covers its own finding");
assert.match(verifySolAcceptance({ approval: a1, record, n: 2 }).reason, /different finding/, "verify: never covers another finding");
const otherHead = buildBlockersRecord({ headSha: H2, baseSha: BASE, findings: parsed.findings, timestamp: record.timestamp });
assert.match(verifySolAcceptance({ approval: a1, record: otherHead, n: 1 }).reason, /different version/, "verify: never covers another head");
const rerun = { ...record, timestamp: iso(NOW - 1000) };
assert.match(verifySolAcceptance({ approval: a1, record: rerun, n: 1 }).reason, /earlier Sol run/, "verify: stale after Sol re-runs on the same head");
const reworded = buildBlockersRecord({ headSha: H1, baseSha: BASE, timestamp: record.timestamp,
  findings: [{ ...parsed.findings[0], text: "something else" }, parsed.findings[1]] });
assert.match(verifySolAcceptance({ approval: a1, record: reworded, n: 1 }).reason, /different finding/, "verify: a reworded finding is not the one he accepted");
assert.match(verifySolAcceptance({ approval: { ...a1, reason: "" }, record, n: 1 }).reason, /no usable reason/, "verify: the reason is required");
assert.match(verifySolAcceptance({ approval: { ...a1, reason: "a different reason" }, record, n: 1 }).reason, /recorded reply does not match/, "verify: the reason must be the one his reply gave");
assert.match(verifySolAcceptance({ approval: { ...a1, reply: "accept 999999 we never sell before switch-on" }, record, n: 1 }).reason, /recorded reply does not match/, "verify: the reply must carry the request's code");
assert.match(verifySolAcceptance({ approval: a1, record, n: 1, checkReply: () => { throw new Error("picture attached"); } }).reason, /words alone/, "verify: his reply must be words alone");
const tampered = { ...a1, payload: JSON.stringify({ ...JSON.parse(a1.payload), finding: { ...parsed.findings[0], severity: "BLOCKER" } }) };
assert.match(verifySolAcceptance({ approval: tampered, record, n: 1 }).reason, /different finding/, "verify: an edited payload is refused");

// ── every BLOCKER/HIGH must be accepted before the log and the proof ────────
const got1 = collectAcceptances({ record, readAcceptance: (n) => readAcceptance(H1, n), checkReply: assertReplyAlone });
assert.match(got1.problem, /finding 2: Mason has not accepted it/, "collect: one accepted of two is not enough");const c2 = request(2);
assert.equal(reply(`accept ${c2} the grant is added by the next PR`).ok, true, "finding 2 accepted by its own code");
const got = collectAcceptances({ record, readAcceptance: (n) => readAcceptance(H1, n), checkReply: assertReplyAlone });
assert.equal(got.problem, undefined, `collect: both accepted (${got.problem})`);
const entry = decisionLogEntry({ record, accepted: got.accepted });
assert.match(entry, /^## \d{4}-\d{2}-\d{2} — #1688: Mason owner-accepted 2 Sol finding\(s\)/, "log: names the PR");
assert.match(entry, /\*\*Decision \(Mason, owner-accepted/, "log: a Decision line naming Mason");
assert.match(entry, /Finding 1 \(HIGH\) at `src\/pages\/Sales\.tsx:40`, text sha256 `[0-9a-f]{16}`.*\n  Mason's reason: we never sell before switch-on/, "log: location, hash and his reason");
assert.equal(entry.includes("skips the registration check"), false, "log: never publishes the finding's wording (an unfixed hole)");
assert.equal(entry.includes(textHash(parsed.findings[0].text)), true, "log: the hash names the exact text");
assert.doesNotMatch(entry, /What this implies|proof covers|carries like|may land|reviewer|Sol review/i, "log: records the decision only, nothing addressed to reviewers (#1731 round 8)");
assert.match(entry, /left unfixed\.\n- Finding 1/, "log: the decision line, then the findings");
assert.equal(findingLocation("prose with no file"), "(location not stated)", "log: no location, none invented");
assert.equal(findingLocation("buyer@example.com - leaked"), "(location not stated)", "log: an email address is never a location");
assert.equal(findingLocation("node_modules/@types/x/index.d.ts:3 - y"), "`node_modules/@types/x/index.d.ts:3`", "log: a scoped package path still is");
assert.deepEqual(gateFilesIn(["src/a.ts", ".claude/hooks/x.mjs", "scripts/write-codex-push-proof.mjs", "docs/a.md", "package.json"]),
  [".claude/hooks/x.mjs", "scripts/write-codex-push-proof.mjs", "package.json"], "gate files: hooks, the proof writer and package.json are refused");
{
  const pkg = (v, dep = "^1.0.0") => JSON.stringify({ name: "crx", version: v, dependencies: { a: dep } });
  const lock = (v, dep = "1.0.0") => JSON.stringify({ name: "crx", version: v, packages: { "": { version: v }, "node_modules/a": { version: dep } } });
  const files = {
    "package.json": [pkg("0.0.0"), pkg("0.1.0")],
    "package-lock.json": [lock("0.0.0"), lock("0.1.0")],
  };
  assert.deepEqual(gateFilesIn(["package.json", "package-lock.json", ".github/x.mjs"], (p) => files[p]), [".github/x.mjs"],
    "gate files: a version-only package.json/lock change is not a gate change");
  files["package.json"] = [pkg("0.0.0"), pkg("0.1.0", "^2.0.0")];
  files["package-lock.json"] = [lock("0.0.0"), lock("0.1.0", "2.0.0")];
  assert.deepEqual(gateFilesIn(["package.json", "package-lock.json"], (p) => files[p]), ["package.json", "package-lock.json"],
    "gate files: a dependency change still counts");
  files["package.json"] = [null, pkg("0.1.0")];
  files["package-lock.json"] = [lock("0.0.0"), "not json"];
  assert.deepEqual(gateFilesIn(["package.json", "package-lock.json"], (p) => files[p]), ["package.json", "package-lock.json"],
    "gate files: an unreadable or new package file still counts");
  assert.equal(packageVersionOnlyChange(pkg("0.0.0"), pkg("0.0.0")), true, "gate files: identical is version-only");
  assert.deepEqual(gateFilesIn(["scripts/lib/x.mjs"], () => [pkg("0.0.0"), pkg("0.1.0")]), ["scripts/lib/x.mjs"],
    "gate files: the exemption is only for the two package files");
}
assert.equal(decisionLogEntry({ record, accepted: got.accepted }), entry, "log: deterministic");
const log = "# Decision Log\n\nIntro.\n\n## 2026-11-09 — older\n\nbody\n";
assert.equal(insertDecisionEntry(log, entry), `# Decision Log\n\nIntro.\n\n${entry}## 2026-11-09 — older\n\nbody\n`, "log: newest first");
assert.equal(insertDecisionEntry(log.replace(/\n/g, "\r\n"), entry), insertDecisionEntry(log, entry), "log: line endings do not matter");

// ── the gates accept the carried proof only for its own head and base ───────
const proof = buildCarryForwardProof({
  headSha: H2, baseSha: BASE, source: { head_sha: H1, base_sha: BASE, timestamp: record.timestamp }, mode: "owner_accepted", timestamp: iso(NOW),
});
proof.owner_accepted = got.accepted.map((a) => ({ n: a.payload.finding.n, reason: a.reason }));
assert.equal(carriedSolProof(proof), true, "gate: owner_accepted is a carried Sol proof");
assert.equal(proofValid(proof, H2, NOW, BASE), true, "gate: valid for its exact head and base");
assert.equal(proofValid(proof, H1, NOW, BASE), false, "gate: not for the reviewed head");
assert.equal(proofValid(proof, H2, NOW, "d".repeat(40)), false, "gate: not for another base");
assert.equal(proofValid({ ...proof, owner_accepted: [] }, H2, NOW, BASE), false, "gate: no acceptances, no proof");
assert.equal(proofValid({ ...proof, carry: { ...proof.carry, from_base: "d".repeat(40) } }, H2, NOW, BASE), false, "gate: the base cannot move");
// A base-merge carry of an owner-accepted review, from any writer, never counts (Mason, 2026-11-22, #2226).
{
  const moved = "d".repeat(40);
  const later = buildCarryForwardProof({ headSha: "e".repeat(40), baseSha: moved, source: proof, mode: "collision_check", timestamp: iso(NOW) });
  assert.equal(carriedSolProof(later), false, "gate: an owner-accepted review carried onto a newer base is not a proof");
  const { owner_accepted: _dropped, ...unlisted } = later;
  assert.equal(carriedSolProof(unlisted), false, "gate: nor when the carry dropped the acceptance list");
  const clean = buildCarryForwardProof({ headSha: "e".repeat(40), baseSha: moved, source: { head_sha: H1, base_sha: BASE, timestamp: record.timestamp }, mode: "collision_check", timestamp: iso(NOW) });
  assert.equal(carriedSolProof(clean), false, "gate: a carry that records no review kind is not a proof (Sol r8 HIGH 1)");
  clean.review_ref = "origin/main";
  assert.equal(carriedSolProof(clean), true, "gate: a clean main review still carries onto a newer base");
  // A staging merge never carries, even a proof minted before that rule (Mason, 2026-11-22, Sol r7 HIGH 1).
  assert.equal(carriedSolProof({ ...clean, review_ref: "origin/staging" }), false, "gate: a staging-carried proof is not a proof");
  assert.equal(carriedSolProof({ ...clean, carry: { ...clean.carry, mode: "disjoint" }, review_ref: "origin/staging" }), false, "gate: nor a free staging carry");
  // A same-base restamp or post_apply on top of that base move does not launder it (Sol r8, #2226).
  for (const mode of ["restamp", "post_apply"]) {
    const relaundered = buildCarryForwardProof({ headSha: "f".repeat(40), baseSha: moved, source: later, mode, timestamp: iso(NOW) });
    assert.equal(relaundered.carry.from_base, relaundered.base_sha, `gate: the ${mode} itself keeps its source's base`);
    assert.equal(carriedSolProof(relaundered), false, `gate: a ${mode} cannot carry an acceptance past the base it was given on`);
    const { owner_accepted: _gone, ...unlistedRe } = relaundered;
    assert.equal(carriedSolProof(unlistedRe), false, `gate: nor a ${mode} that dropped the acceptance list`);
    assert.equal(carriedSolProof({ ...relaundered, carry: { ...relaundered.carry, root_review: { ...relaundered.carry.root_review, owner_accepted: false } } }), false,
      `gate: nor a ${mode} whose root lost its mark but kept the list`);
  }
}
assert.equal(proofValid(proof, H2, NOW + 24 * 60 * 60 * 1000, BASE), false, "gate: expires with the Sol run it came from");

// A later carry (a main merge, a restamp, post-apply records) keeps the acceptance on record.
const chained = buildCarryForwardProof({ headSha: "e".repeat(40), baseSha: BASE, source: proof, mode: "post_apply", timestamp: iso(NOW) });
assert.equal(chained.carry.root_review.owner_accepted, true, "chain: the root review stays marked owner-accepted");
assert.deepEqual(chained.owner_accepted, proof.owner_accepted, "chain: the acceptances travel with the proof");
assert.equal(carriedSolProof(chained), true, "chain: a same-base post_apply of an owner-accepted proof still counts");
assert.equal("owner_accepted" in buildCarryForwardProof({ headSha: H2, baseSha: BASE, source: { head_sha: H1, base_sha: BASE, timestamp: iso(NOW) }, mode: "restamp" }), false,
  "chain: an ordinary carry gains no acceptance");

// ── Skipping: one request, one exact reply, no code (Mason, 2026-11-21; exact replies only since 2026-11-24, #2271) ──
// The whole reply is ONE line: `skip` (all shown) or `skip 1 3` (those). Nothing else skips, "yes, <reason>"
// included. No free-text reason line either (Taha, 2026-11-25, Sol r3: "skip" + "except finding 2" skipped both).
const skips = (reply) => { const r = skipFromReply(reply); return Boolean(r) && !r.refused; };
for (const yes of ["skip", "Skip.", "SKIP!", "  skip  "]) {
  assert.deepEqual(skipFromReply(yes), { all: true }, `skip: "${yes}" skips everything shown`);
}
// #2271: "yes, skip 1" and "yes, except 2" skipped EVERY finding. Now no free-text reply skips anything;
// one that starts like a skip or a yes comes back refused, so the hook says NOT SKIPPED out loud.
for (const no of ["yes", "Yes.", "yes, skip 1", "yes, except 2", "Yes, too small to ever matter.", "yes - we never sell before switch-on",
  "yes, I object to waiving these", "yes, subject to Taha signing off", "skip all", "skip them", "skip it", "skip 1 but fix 3", "skip?",
  "Skip I agree skip it", "skip\nreason one\nreason two",
  // Sol r1-r3 (2026-11-25): a second line never rides along, so it can never narrow or widen what is skipped.
  "skip\ntoo small to ever affect the business", "skip\nexcept finding 2", "skip\n1 and 3", "Skip 1 3\r\nnot worth it", "skip 2\n\nnot worth it",
  "skip\u000b2", "skip\f2 3", "skip\u20281",
  // Sol r5: only ONE trailing mark is dropped, and a missing space still gets a loud refusal.
  "skip...", "skip!!", "skip1", "skip 1 3..."]) {
  const r = skipFromReply(no);
  assert.equal(r?.refused, true, `skip: "${no.replace(/\n/g, "\\n")}" is refused, not a skip`);
  assert.match(skipSelection(r, [{ n: 1 }, { n: 2 }]).problem, /skip \(all of them\) or skip and the numbers/, `selection: "${no.replace(/\n/g, "\\n")}" skips nothing and says the exact reply`);
}
for (const no of ["I disagree", "I don't want that", "don't fix", "do not fix them", "accept", "accept all", "leave them", "please skip", "accept skip", "ok skip them",
  "I disagree, fix it later", "do you disagree?", "disagree"]) {
  assert.equal(skipFromReply(no), null, `skip: "${no}" skips nothing (exact replies only)`);
}
// A skip counts only for the PR it was given for (Sol gate rounds 3-4).
{
  const U7 = "https://github.com/croprxsolutions/CRX_Manager_V1.0/pull/7";
  const pr7 = { number: 7, url: U7, exactHead: true };
  const acc = (n, u = U7) => ({ pull_request: n, pull_request_url: u });
  assert.equal(ownerAcceptedForPr({ verdict: "clean" }, pr7), true, "PR binding: a plain clean proof is unaffected");
  assert.equal(ownerAcceptedForPr({ verdict: "clean" }, { ...pr7, exactHead: false }), true, "PR binding: a plain proof may still cover later low-risk commits");
  assert.equal(ownerAcceptedForPr({ owner_accepted: [acc(7), acc(7)] }, pr7), true, "PR binding: own PR at its exact version");
  assert.equal(ownerAcceptedForPr({ owner_accepted: [acc(7)] }, { ...pr7, url: `${U7}/` }), true, "PR binding: a trailing slash does not matter");
  assert.equal(ownerAcceptedForPr({ owner_accepted: [acc(7)] }, { ...pr7, exactHead: false }), false, "PR binding: never across later commits");
  assert.equal(ownerAcceptedForPr({ owner_accepted: [acc(7), acc(8)] }, pr7), false, "PR binding: a skip from another PR is refused");
  assert.equal(ownerAcceptedForPr({ owner_accepted: [acc(7, "https://github.com/someone/fork/pull/7")] }, pr7), false, "PR binding: the same number in another repository is refused");
  assert.equal(ownerAcceptedForPr({ owner_accepted: [{ pull_request: 7 }] }, pr7), false, "PR binding: an acceptance with no repository is refused");
  assert.equal(ownerAcceptedForPr({ owner_accepted: [acc(7)] }, { number: 7, exactHead: true }), false, "PR binding: a gate that cannot name the PR's address refuses");
  assert.equal(ownerAcceptedForPr({ owner_accepted: [] }, pr7), false, "PR binding: an empty list is refused");
  assert.equal(ownerAcceptedForPr({ owner_accepted: null }, pr7), false, "PR binding: a damaged list is refused");
  assert.equal(ownerAcceptedForPr({ carry: { mode: "carry_forward", root_review: { owner_accepted: true } } }, pr7), false, "PR binding: a carry that lost its acceptance list is refused");
  assert.equal(ownerAcceptedForPr({ carry: { mode: "owner_accepted" } }, pr7), false, "PR binding: an owner-accepted carry with no list is refused");
}
assert.deepEqual(skipFromReply("skip 1 3"), { numbers: [1, 3] }, "skip: numbers");
assert.deepEqual(skipFromReply("skip 1, 3 and 4"), { numbers: [1, 3, 4] }, "skip: a list with commas and and");
for (const no of ["ok", "yesterday it worked", "I approve", "move on", "merge it", "no", "no, fix it", "don't fix finding 2", "accept 1 3",
  "accept only if the totals reconcile", "accept all 1 3", "accept 123456", "accept 123456 fine by me", "I don't want that approach", "skipped", "", "\n\n"]) {
  assert.equal(skipFromReply(no), null, `skip: "${no}" is not a skip`);
}
for (const no of ["skip 123", "skip the explanation and fix it", "skip\nand merge\nnow"]) {
  assert.equal(skipFromReply(no)?.refused, true, `skip: "${no.replace(/\n/g, "\\n")}" is refused`);
}
const shownF = [{ n: 1 }, { n: 3 }];
assert.deepEqual(skipSelection({ all: true }, shownF), { numbers: [1, 3] }, "selection: all = every finding shown");
assert.deepEqual(skipSelection({ numbers: [3, 1] }, shownF), { numbers: [1, 3] }, "selection: sorted");
assert.match(skipSelection({ numbers: [2] }, shownF).problem, /not in the list/, "selection: a number he was not shown skips nothing");
assert.match(skipSelection({ numbers: [0] }, shownF).problem, /not in the list/, "selection: 0 skips nothing");
assert.match(skipSelection({ numbers: [1, 1] }, shownF).problem, /twice/, "selection: a repeat skips nothing");

{
  const H3 = "d".repeat(40);
  const rec3 = buildBlockersRecord({ headSha: H3, baseSha: BASE, findings: [
    { n: 1, severity: "HIGH", text: "src/a.ts:1 - one" },
    { n: 2, severity: "BLOCKER", text: "src/b.ts:2 - two" },
    { n: 3, severity: "HIGH", text: "src/c.ts:3 - three" },
  ], timestamp: iso(NOW - 60 * 60 * 1000) });
  const shownFor = {};
  const skipReq = (numbers, code = String(codeSeq++), extra = {}) => {
    const text = buildSolSkipPayload({ record: rec3, numbers, pullRequest: 2200, pullRequestUrl: "https://github.com/croprxsolutions/CRX_Manager_V1.0/pull/2200", issuedAt: iso(NOW - 1000),
      expiresAt: iso(skipDeadlineMs(rec3, NOW - 1000, 24 * 60 * 60 * 1000)), nonce: `skipnonce${code}`, code, sessionId: SESSION, ...extra });
    writeApprovalRequest(stateDir, text);
    shownFor[code] = JSON.parse(text).summary.join("\n");
    return { code, payload: JSON.parse(text) };
  };
  const skipReply = (code, text, opts = {}) => recordReplyApproval({
    code, dirs, reply: text, sessionId: opts.sessionId ?? SESSION, now: opts.now ?? NOW, readMark: skipMarkFor(shownFor[code] ?? "", text), form: "skip", skip: skipFromReply(text),
  });
  const r1 = skipReq([1, 3]);
  assert.equal(Date.parse(r1.payload.expiresAt), Date.parse(rec3.timestamp) + 24 * 60 * 60 * 1000, "request: deadline never past the Sol run's own 24 hours");
  assert.match(r1.payload.summary.join("\n"), /Finding 1 of 3 \(HIGH\).*\nFinding 3 of 3 \(HIGH\)/, "request: lists only the findings asked about");
  assert.match(r1.payload.summary.join("\n"), /To leave them all unfixed, reply: skip\nTo skip only some, reply skip and their numbers \(for example: skip 1\)/, "request: gives the two exact replies");
  assert.match(r1.payload.summary.join("\n"), /Send it alone, on one line\. Any other reply skips nothing, yes and a second line included\./, "request: says nothing else skips");
  assert.doesNotMatch(r1.payload.summary.join("\n"), /your reason/, "request: never asks for a reason");
  assert.doesNotMatch(r1.payload.summary.join("\n"), /Reply yes/, "request: never invites a yes");
  assert.match(r1.payload.summary.join("\n"), /Pull request: croprxsolutions\/CRX_Manager_V1\.0#2200 /, "request: names the repository and PR");
  assert.doesNotMatch(r1.payload.summary.join("\n"), /accept \d{6}/, "request: no code to type");
  const shownText = r1.payload.summary.join("\n");
  const resolveSkip = (shown, sessionId = SESSION) => resolvePlainReply({ dirs, sessionId, readShown: () => shown, purposes: [OWNER_SOL_SKIP_PURPOSE] });
  assert.equal(resolveSkip(shownText).code, r1.code, "resolve: the summary shown alone picks its request");
  assert.match(resolveSkip(`${shownText}\nAlso, want me to merge?`).reason, /did not show/, "resolve: summary plus other words picks nothing");
  // Mason, 2026-11-23: a conversation that shows him the request word for word may take his skip.
  assert.equal(resolveSkip(shownText, "other-session-99").code, r1.code, "resolve: another conversation that shows the summary picks it");
  assert.equal(resolveSkip("Merged #900.", "other-session-99").silent, true, "resolve: another conversation that did not show it stays silent");
  assert.notEqual(resolvePlainReply({ dirs, sessionId: SESSION, readShown: () => shownText }).code, r1.code, "resolve: 'I approve' never answers a skip request");
  assert.match(recordReplyApproval({ code: r1.code, dirs, reply: `approve ${r1.code}`, sessionId: SESSION, readMark: markFor("x") }).reason, /answer it with: skip/, "approve never skips");
  assert.match(recordReplyApproval({ code: r1.code, dirs, reply: `accept ${r1.code} fine by me`, sessionId: SESSION, readMark: markFor("x"), form: "accept", reason: "fine by me" }).reason,
    /answer it with: skip/, "the old accept form never answers a skip request");
  {
    const c = request(1, { sessionId: "other-session-99" });
    assert.match(recordReplyApproval({ code: c, dirs, reply: `accept ${c} fine by me`, sessionId: SESSION, readMark: markFor("x"), form: "accept", reason: "fine by me", readShown: () => "anything" }).reason,
      /accept it there/, "the old per-finding accept form stays in the session that built the request");
  }
  assert.match(skipReply(r1.code, "skip 2").reason, /not in the list/, "reply: a number not shown skips nothing");
  assert.match(skipReply(r1.code, "skip", { now: NOW + 25 * 60 * 60 * 1000 }).reason, /expired/, "reply: a stale request skips nothing");
  const ok3 = skipReply(r1.code, "skip 3");
  assert.equal(ok3.ok, true, `reply: skip 3 records (${ok3.reason})`);
  assert.deepEqual(ok3.selected, [3], "reply: only finding 3");
  const receipts = readSkipReceipts(stateDir, H3);
  assert.equal(receipts.length, 1, "one receipt for the reply");
  assert.deepEqual(receipts[0].selected, [3]);
  { const v = verifySolSkip({ approval: receipts[0], record: rec3, checkReply: assertReplyAlone, checkShown: assertSkipShown }); assert.equal(v.ok, true, `verify: the receipt holds (${v.reason})`); }
  assert.match(verifySolSkip({ approval: receipts[0], record: rec3, checkReply: assertReplyAlone }).reason, /was not checked/, "verify: what he was shown must be checked");
  assert.match(verifySolSkip({ approval: { ...receipts[0], replyMark: skipMarkFor("Another request's summary", "skip 3")() }, record: rec3, checkShown: assertSkipShown }).reason,
    /this request's summary/, "verify: a skip sent for another request never counts");
  assert.match(verifySolSkip({ approval: { ...receipts[0], selected: [1, 3] }, record: rec3 }).reason, /does not match/, "verify: an edited selection is refused");
  assert.match(verifySolSkip({ approval: { ...receipts[0], reply: "skip" }, record: rec3 }).reason, /does not match/, "verify: the reply must give the same selection");
  assert.match(verifySolSkip({ approval: receipts[0], record: { ...rec3, timestamp: iso(NOW - 1000) } }).reason, /earlier Sol run/, "verify: a re-run of Sol voids it");
  assert.match(verifySolSkip({ approval: receipts[0], record: { ...rec3, head_sha: H2 } }).reason, /different version/, "verify: another head voids it");
  assert.match(verifySolSkip({ approval: receipts[0], record: rec3, checkReply: () => { throw new Error("picture attached"); } }).reason, /words alone/, "verify: words alone");
  assert.match(verifySolSkip({ approval: { ...receipts[0], replyMark: { ...receipts[0].replyMark, words: "skip" } }, record: rec3 }).reason, /does not hold the recorded reply/,
    "verify: the transcript mark must hold the recorded reply");
  assert.match(verifySolSkip({ approval: { ...receipts[0], replyMark: { ...receipts[0].replyMark, transcript: path.join(root, "other-session.jsonl") } }, record: rec3 }).reason,
    /not in the conversation the receipt names/, "verify: the mark must be in the conversation the receipt names");

  const readNone = () => null;
  assert.match(collectAcceptances({ record: rec3, readAcceptance: readNone, readSkips: () => readSkipReceipts(stateDir, H3) }).problem, /finding 1/,
    "collect: findings 1 and 2 still open");
  const r2 = skipReq(undefined);
  assert.equal(r2.payload.findings.length, 3, "request: --all lists every finding");
  assert.match(skipReply(r2.code, "yes, skip 1").reason, /skip \(all of them\) or skip and the numbers/, "reply: #2271 'yes, skip 1' skips nothing");
  assert.match(skipReply(r2.code, "yes, except 2").reason, /skip \(all of them\) or skip and the numbers/, "reply: #2271 'yes, except 2' skips nothing");
  assert.equal(readSkipReceipts(stateDir, H3).length, 1, "reply: a refused reply writes no receipt");
  assert.equal(skipReply(r2.code, "skip").ok, true, "reply: skip skips them all");
  const got3 = collectAcceptances({ record: rec3, readAcceptance: readNone, readSkips: () => readSkipReceipts(stateDir, H3), checkReply: assertReplyAlone, checkShown: assertSkipShown });
  assert.equal(got3.problem, undefined, `collect: all three skipped (${got3.problem})`);
  assert.deepEqual(got3.accepted.map((a) => [a.payload.finding.n, a.reason]), [[1, SKIP_REASON], [2, SKIP_REASON], [3, SKIP_REASON]]);
  const e3 = decisionLogEntry({ record: rec3, accepted: got3.accepted });
  assert.match(e3, /\*\*Decision \(Mason, by chat reply, .*Mason chose to leave each one unfixed\./, "log: plain-reply wording");
  assert.match(e3, /Finding 2 \(BLOCKER\) at `src\/b\.ts:2`.*\n  Mason chose to leave it unfixed \(plain reply, ref /, "log: fixed wording per finding");
  assert.equal(e3.includes(" - two"), false, "log: never the finding's wording");
  const e3y = decisionLogEntry({ record: rec3, accepted: got3.accepted.map((a) => ({ ...a, reason: "too small to ever matter" })) });
  assert.match(e3y, /Finding 2 \(BLOCKER\) at `src\/b\.ts:2`.*\n {2}Mason's reason: too small to ever matter \(ref /, "log: a yes reply's reason is logged");
  assert.doesNotMatch(e3, /may land|reviewer|Sol review/i, "log: nothing addressed to reviewers");
  assert.equal(entry.includes("accept <code>"), true, "log: an old accept-only entry keeps its old wording");

  // The real reply hook, end to end: the summary as the agent's last message, then his one word.
  const r4 = skipReq([1, 2]);
  const transcript = path.join(root, "skip-transcript.jsonl");
  const line = (o) => JSON.stringify(o);
  const tx = (agentText) => writeFileSync(transcript, `${[
    line({ type: "user", message: { role: "user", content: "fix it" } }),
    line({ type: "assistant", message: { id: `m${codeSeq++}`, role: "assistant", content: [{ type: "text", text: agentText }] } }),
  ].join("\n")}\n`);
  const hook = (prompt, sessionId = SESSION) => {
    const res = spawnSync(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), "owner-approval-prompt.mjs")], {
      cwd: root, env: { ...process.env, CLAUDE_PROJECT_DIR: root }, encoding: "utf8", timeout: 30_000,
      input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: sessionId, cwd: root, prompt, transcript_path: transcript }),
    });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout ? JSON.parse(res.stdout).hookSpecificOutput?.additionalContext || "" : "";
  };
  const shown4 = r4.payload.summary.join("\n");
  tx(shown4);
  assert.equal(hook("ok"), "", "hook: 'ok' is ordinary chat and skips nothing");
  assert.match(hook("yes"), /NOT SKIPPED.*skip \(all of them\) or skip and the numbers/, "hook: a bare 'yes' skips nothing and says the exact reply");
  assert.match(hook("yes, skip 1"), /NOT SKIPPED/, "hook: #2271 'yes, skip 1' skips nothing, out loud");
  assert.match(hook("yes, except 2"), /NOT SKIPPED/, "hook: #2271 'yes, except 2' skips nothing, out loud");
  tx(`Here is something else.\n${shown4}`);
  assert.match(hook("skip"), /NOT SKIPPED.*did not show/, "hook: the summary must be the whole last message");
  // 2026-12-01 retro (#2835): with an old request still waiting, "Yes, fix it" to an unrelated
  // question was answered NOT SKIPPED. A yes only counts as a skip attempt if a request was shown.
  tx("Should I fix the skip check so it stops misfiring: yes, or not now?");
  assert.equal(hook("Yes, fix it"), "", "hook: a yes to an unrelated question stays silent while a request waits");
  assert.match(hook("skip both"), /NOT SKIPPED/, "hook: a skip-like reply still says it skipped nothing");
  tx("Merged #900.");
  assert.equal(hook("skip", "other-session-99"), "", "hook: another conversation that did not show it stays silent and skips nothing");
  // Mason, 2026-11-23: the conversation he is talking to shows a captain's request; his word there counts.
  tx(shown4);
  const out = hook("skip", "other-session-99");
  assert.match(out, /SOL FINDINGS SKIPPED — Mason skipped finding\(s\) 1, 2 of 3 on PR #2200/, `hook: one word skips both, from another conversation (${out})`);
  assert.equal(hook("skip"), "", "hook: the same reply again skips nothing more (nothing is waiting, so it is ordinary chat)");
  // Exact one-line replies only (Mason 2026-11-24, #2271; no reason line, Taha 2026-11-25).
  const r5 = skipReq([3]);
  tx(r5.payload.summary.join("\n"));
  assert.match(hook("Yes, too small to ever affect the business"), /NOT SKIPPED/, "hook: 'yes, <reason>' no longer skips");
  assert.match(hook("skip\nexcept finding 2"), /NOT SKIPPED/, "hook: a second line skips nothing, out loud");
  const outR = hook("skip 3");
  assert.match(outR, /SOL FINDINGS SKIPPED — Mason skipped finding\(s\) 3 of 3/, `hook: skip 3 skips (${outR})`);
  {
    const r6 = skipReq([3]);
    assert.equal(skipReply(r6.code, "skip 3").ok, true, "reply: skip 3 records");
    const rc = readSkipReceipts(stateDir, H3).find((r) => JSON.parse(r.payload).code === r6.code);
    const v = verifySolSkip({ approval: rc, record: rec3, checkReply: assertReplyAlone, checkShown: assertSkipShown });
    assert.equal(v.ok, true, `verify: the receipt holds (${v.reason})`);
    assert.equal(v.reason, SKIP_REASON, "verify: the log gets the fixed sentence, never free text");
    assert.match(verifySolSkip({ approval: { ...rc, reply: "skip 3\nexcept 3", replyMark: { ...rc.replyMark, words: "skip 3\nexcept 3" } }, record: rec3 }).reason, /does not hold/,
      "verify: a receipt whose reply has a second line never holds");
  }
  // Mason, 2026-12-08 ("Yes, do 1"; #2835, #3169, #3242): he asks about the request, the agent
  // answers, and his `skip` still counts. Three messages back, or a last message that is a tool call, does not.
  {
    const r7 = skipReq([3]);
    const summary7 = r7.payload.summary.join("\n");
    const txs = (...entries) => writeFileSync(transcript, `${entries.map(line).join("\n")}\n`);
    const agent = (text) => ({ type: "assistant", message: { id: `m${codeSeq++}`, role: "assistant", content: [{ type: "text", text }] } });
    const mason = (text) => ({ type: "user", message: { role: "user", content: text } });
    const toolCall = (id) => ({ type: "assistant", message: { id: `m${codeSeq++}`, role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: {} }] } });
    const toolResult = (id) => ({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });
    txs(mason("fix it"), agent(summary7), mason("why?"), agent("Because."), mason("really?"), agent("Yes."));
    assert.match(hook("skip"), /NOT SKIPPED/, "hook: a request three messages back does not count");
    txs(mason("fix it"), agent(summary7), mason("why?"), toolCall("t1"));
    assert.match(hook("skip"), /NOT SKIPPED/, "hook: a last message that is a tool call leaves nothing shown");
    txs(mason("fix it"), agent(summary7), mason("check the deployment"), agent("The deployment is still running."));
    assert.match(hook("skip"), /NOT SKIPPED/, "hook: an answer that is not about the skip does not revive the request (Terra HIGH)");
    txs(mason("fix it"), agent(summary7), mason("check the deployment"), agent("You can skip the deployment for now."));
    assert.match(hook("skip"), /NOT SKIPPED/, "hook: an answer that says skip about something else does not revive it (Terra HIGH round 2)");
    txs(mason("fix it"), agent(summary7), mason("should we fix these?"), agent("No. Reply skip. (Reference 999999.)"));
    assert.match(hook("skip"), /NOT SKIPPED/, "hook: an answer naming another request's reference does not count");
    txs(mason("fix it"), agent(summary7), mason("should we fix these?"), toolCall("t2"), toolResult("t2"), agent(`No: all known. Reply skip to leave them. (Reference ${r7.code}.)`));
    const out7 = hook("skip");
    assert.match(out7, /SOL FINDINGS SKIPPED — Mason skipped finding\(s\) 3 of 3/, `hook: the request one answer back counts (${out7})`);
    writeFileSync(transcript, `${line(mason("skip"))}\n`, { flag: "a" });
    const rc7 = readSkipReceipts(stateDir, H3).find((r) => JSON.parse(r.payload).code === r7.code);
    assert.ok(rc7, "hook: a receipt was written");
    assert.doesNotThrow(() => assertSkipShown(rc7.replyMark, JSON.parse(rc7.payload)), "proof: the request one answer back still counts");
    assert.throws(() => assertApprovalShown(rc7.replyMark, JSON.parse(rc7.payload)), /last message/,
      "proof: the migration approval check stays last-message-only (Codex P2, #3326)");
    const far = Buffer.byteLength(`${[mason("fix it"), agent(summary7), mason("a"), agent("b"), mason("c"), agent("d")].map(line).join("\n")}\n`);
    txs(mason("fix it"), agent(summary7), mason("a"), agent("b"), mason("c"), agent("d"), mason("skip"));
    assert.throws(() => assertSkipShown({ ...rc7.replyMark, from: far }, JSON.parse(rc7.payload)), /last two/, "proof: three messages back does not count");
  }
  // A skip request still waiting must not swallow a plain `yes` to the migration request he
  // was just shown (Codex P2, #2199).
  skipReq([1]);
  const mig = buildApprovalPayload({
    project: "rhyzpcqhnizqbxphqdkr", migration: "20260914101000_yes_with_skip_waiting", queryHash: "a".repeat(64), pullRequest: 2200,
    prHead: H3, categories: [{ category: "changes-access", reason: "an ALTER FUNCTION on an existing function" }],
    issuedAt: iso(Date.now() - 1000), expiresAt: iso(Date.now() + 20 * 60 * 1000), nonce: "migyesnonce0123456789abcdef012345", code: "771177", sessionId: SESSION,
  });
  writeApprovalRequest(stateDir, mig);
  tx(ownerApprovalSummary(JSON.parse(mig)).join("\n"));
  const outMig = hook("yes");
  assert.match(outMig, /OWNER APPROVAL RECORDED/, `hook: a plain yes to the migration shown goes to the migration, not the waiting skip (${outMig})`);
  // ── Natural skip replies (2026-11-22 retro: on PR #2256 the hook refused four replies Mason meant
  // as skips). Every case runs, so one run lists each failure. ──
  const fails = [];
  const t = (name, fn) => { try { fn(); } catch (e) { fails.push(`${name}: ${e.message.split("\n")[0]}`); } };
  // Since 2026-11-24 (#2271) the looser 2026-11-22 forms skip nothing: exact replies only.
  for (const no of ["Skip I agree skip it", "accept skip", "Skip, I agree.", "please skip", "ok skip them", "yeah accept it", "accept the risk"]) {
    t(`'${no}' skips nothing (exact replies only)`, () => assert.equal(skips(no), false));
  }
  // Security review, 2026-11-22: each of these was read as a skip by a block-list parser.
  for (const no of ["please skip 1 and 2", "skip nothing", "skip none of them", "accept none", "I wont skip", "I wouldn't skip these", "I refuse to accept these",
    "nope skip", "I cant accept that", "skip two", "skip two and three", "skip the minor ones", "skip the low severity ones", "skip the nits", "skip this",
    "accept this", "skip 1 keep 2", "accept 1 reject 2", "skip 1, repair 2", "accept the risk on 2, patch 3", "skip 1 of 3", "skip for 2 days",
    "skip the details", "skip the summary", "skip the jargon please", "skip the review", "I accept your recommendation", "skip until Taha checks",
    "skip before the release", "skip them before merging", "skip, address them", "I might accept", "skip 1 or 2", "skip finding one", "skip the risk", "skip the risk talk", "accept the"]) {
    t(`'${no}' skips nothing (security review)`, () => assert.equal(skips(no), false));
  }
  for (const no of ["Skip I agree skip it?", "skip it if Taha agrees", "accept skip but fix 2 first", "skip them when the release is out", "skip, but why?",
    "don't skip", "do not accept that", "never skip these", "skip all except 2", "skip the 2nd one", "skip one of them", "skip the rest", "hold on, skip",
    "skip it later", "skip and fix it", "accept skip 1 all", "skip it 1", "accept 1234567", "I'll skip lunch today then we can talk about the plan for next week ok"]) {
    t(`'${no}' still skips nothing`, () => assert.equal(skips(no), false));
  }
  t("selection: an unshown number already skipped is ignored", () => assert.deepEqual(skipSelection({ numbers: [1, 2, 3] }, [{ n: 1 }, { n: 2 }], [3]), { numbers: [1, 2], ignored: [3] }));
  t("selection: an unshown number NOT skipped still refuses", () => assert.match(skipSelection({ numbers: [1, 2, 3] }, [{ n: 1 }, { n: 2 }], [4]).problem, /finding 3 was not in the list/));
  t("selection: only already-skipped numbers skips nothing new", () => assert.match(skipSelection({ numbers: [3] }, [{ n: 1 }], [3]).problem, /names no finding/));
  t("selection: a shown number is never 'ignored'", () => assert.deepEqual(skipSelection({ numbers: [1] }, [{ n: 1 }], [1]), { numbers: [1] }));
  // Finding 3 skipped by an earlier reply in the SAME Sol run, then 1 and 2 shown: "skip 1 2 and 3".
  const rec5 = buildBlockersRecord({ headSha: "f".repeat(40), baseSha: BASE, findings: rec3.findings, timestamp: iso(NOW - 30 * 60 * 1000) });
  const reqFor = (rec, numbers) => {
    const code = String(codeSeq++);
    const text = buildSolSkipPayload({ record: rec, numbers, pullRequest: 2200, pullRequestUrl: "https://github.com/croprxsolutions/CRX_Manager_V1.0/pull/2200", issuedAt: iso(NOW - 1000),
      expiresAt: iso(skipDeadlineMs(rec, NOW - 1000, 24 * 60 * 60 * 1000)), nonce: `skipnonce${code}`, code, sessionId: SESSION });
    writeApprovalRequest(stateDir, text);
    shownFor[code] = JSON.parse(text).summary.join("\n");
    return code;
  };
  const a5 = reqFor(rec5, [1, 2]);
  t("reply: 'skip 1 2 and 3' with 3 NOT yet skipped still refuses", () => assert.match(skipReply(a5, "skip 1 2 and 3").reason ?? "", /finding 3 was not in the list/));
  t("reply: skip 3 first", () => assert.equal(skipReply(reqFor(rec5, [3]), "skip 3").ok, true));
  const b5 = reqFor(rec5, [1, 2]);
  const ok5 = skipReply(b5, "skip 1 2 and 3");
  t("reply: 'skip 1 2 and 3' after 3 was skipped records 1 and 2", () => { assert.equal(ok5.ok, true, ok5.reason); assert.deepEqual(ok5.selected, [1, 2]); });
  const rcpt5 = readSkipReceipts(stateDir, "f".repeat(40)).find((r) => JSON.parse(r.payload).code === b5);
  t("receipt: records the ignored number", () => assert.deepEqual(rcpt5?.ignored, [3]));
  t("verify: the receipt holds", () => { const v = verifySolSkip({ approval: rcpt5, record: rec5, checkReply: assertReplyAlone, checkShown: assertSkipShown }); assert.equal(v.ok, true, v.reason); });
  t("verify: an edited ignored list is refused", () => assert.match(verifySolSkip({ approval: { ...rcpt5, ignored: [] }, record: rec5 }).reason ?? "", /does not hold|does not match/));
  t("collect: all three covered", () => {
    const got = collectAcceptances({ record: rec5, readAcceptance: () => null, readSkips: () => readSkipReceipts(stateDir, "f".repeat(40)), checkReply: assertReplyAlone, checkShown: assertSkipShown });
    assert.equal(got.problem, undefined, got.problem);
    assert.deepEqual(got.accepted.map((a) => a.payload.finding.n), [1, 2, 3]);
  });
  t("collect: a receipt whose ignored finding no other receipt skipped does not count", () => {
    const only = () => readSkipReceipts(stateDir, "f".repeat(40)).filter((r) => JSON.parse(r.payload).code === b5);
    assert.match(collectAcceptances({ record: rec5, readAcceptance: () => null, readSkips: only, checkReply: assertReplyAlone, checkShown: assertSkipShown }).problem ?? "", /finding 1/);
  });
  // A skip from an EARLIER Sol run on the same head does not make a number ignorable.
  const rec5b = { ...rec5, timestamp: iso(NOW - 10 * 60 * 1000) };
  t("reply: a skip from an earlier Sol run on this head does not count", () => assert.match(skipReply(reqFor(rec5b, [1, 2]), "skip 1 2 and 3").reason ?? "", /finding 3 was not in the list/));
  // The real hook, end to end.
  for (const said of ["skip", "skip 1 2"]) {
    const r = skipReq([1, 2]);
    tx(r.payload.summary.join("\n"));
    t(`hook: '${said}' skips both`, () => assert.match(hook(said), /SOL FINDINGS SKIPPED — Mason skipped finding\(s\) 1, 2 of 3/));
  }
  t("hook: a question still skips nothing", () => { const r = skipReq([1, 2]); tx(r.payload.summary.join("\n")); assert.match(hook("Skip I agree skip it?"), /NOT SKIPPED/); });
  assert.equal(fails.length, 0, `natural skip replies:\n  ${fails.join("\n  ")}`);
  // A mixed run (2 repeats of his skips + 2 NEW): asking for the NEW numbers lists the repeats too, so one
  // `skip` covers the run and --log has every finding (PR #2620, Sol r22, 2026-12-07).
  {
    const H9 = "9".repeat(40);
    const when = "2026-12-07T18:00:00.000Z";
    const cand = (n, severity, text) => ({ key: `d240b31a7419/${n}`, root: { head_sha: H2, ref: "d240b31a7419aaaa", n, accepted_at: when, severity }, severity, text, pull_request: 2200, pull_request_url: "https://github.com/croprxsolutions/CRX_Manager_V1.0/pull/2200" });
    const rec9 = buildBlockersRecord({ headSha: H9, baseSha: BASE, timestamp: iso(NOW - 20 * 60 * 1000), findings: [
      { n: 1, severity: "HIGH", text: "src/a.ts:1 - one", same_as: "d240b31a7419/1" },
      { n: 2, severity: "BLOCKER", text: "src/b.ts:2 - two", same_as: "d240b31a7419/2" },
      { n: 3, severity: "HIGH", text: "src/c.ts:3 - three", same_as: null },
      { n: 4, severity: "HIGH", text: "src/d.ts:4 - four", same_as: null },
    ], carryCandidates: [cand(1, "HIGH", "src/a.ts:9 - one then"), cand(2, "HIGH", "src/b.ts:2 - two then")] });
    const code = reqFor(rec9, [3, 4]);
    const shown = shownFor[code];
    assert.deepEqual([...shown.matchAll(/^Finding (\d) of 4/gm)].map((m) => m[1]), ["1", "2", "3", "4"], "mixed: the repeats are listed too");
    assert.match(shown, /Finding 1 of 4 .*\n {2}Sol says you already skipped this on Dec 7, 2026\. The file may have changed since then, so judge it again as written here\.\n/, "mixed: no proof the code is unchanged, so it says so");
    assert.match(shown, /Finding 2 of 4 .*\n {2}Sol says you already skipped this on Dec 7, 2026\. The file may have changed[^.]*\. It was HIGH then and is BLOCKER now\.\n/, "mixed: a raised severity is said");
    assert.doesNotMatch(shown, /Finding 3 of 4 .*\n {2}Sol says/, "mixed: a NEW finding is not marked");
    assert.match(shown, /\nTo skip only some, reply skip and their numbers \(for example: skip 1\)/, "mixed: the example never names the whole list");
    const same = buildSolSkipPayload({ record: rec9, numbers: [3], pullRequest: 2200, pullRequestUrl: "https://github.com/croprxsolutions/CRX_Manager_V1.0/pull/2200", sameChange: (file) => file === "src/a.ts", expiresAt: iso(NOW) });
    assert.match(JSON.parse(same).summary.join("\n"), /Finding 1 of 4 .*\n  Sol says you already skipped this on Dec 7, 2026\.\n/, "mixed: unchanged code gets the plain line");
    const twice = { ...rec9, findings: rec9.findings.map((f) => (f.n === 2 ? { ...f, same_as: "d240b31a7419/1" } : f)) };
    assert.doesNotMatch(shownFor[reqFor(twice, [3, 4])], /already skipped|Finding [12] of/, "mixed: one earlier skip claimed twice counts for neither");
    assert.equal(skipReply(code, "skip").ok, true, "mixed: one skip");
    const receipts9 = () => readSkipReceipts(stateDir, H9);
    const got = collectAcceptances({ record: rec9, readAcceptance: () => null, readSkips: receipts9, checkReply: assertReplyAlone, checkShown: assertSkipShown });
    assert.equal(got.problem, undefined, `mixed: --log has every finding (${got.problem})`);
    assert.match(decisionLogEntry({ record: rec9, accepted: got.accepted }), /owner-accepted 4 Sol finding/, "mixed: the entry is written");
    assert.match(verifySolSkip({ approval: receipts9()[0], record: { ...rec9, carry_candidates: [] }, checkShown: assertSkipShown }).reason, /earlier skip/,
      "mixed: a shown date must match the run's own list");
    // Never marked or added without his skip behind it: a label naming nothing shown, another file, or another PR.
    const bare = { ...rec9, carry_candidates: [cand(1, "HIGH", "src/z.ts:1 - elsewhere"), { ...cand(2, "HIGH", "src/b.ts:2 - two then"), pull_request: 1 }] };
    assert.doesNotMatch(shownFor[reqFor(bare, [3, 4])], /already skipped|Finding [12] of/, "mixed: an unproven repeat is left out");
    const fork = { ...rec9, carry_candidates: rec9.carry_candidates.map((c) => ({ ...c, pull_request_url: "https://github.com/someone/fork/pull/2200" })) };
    assert.doesNotMatch(shownFor[reqFor(fork, [3, 4])], /already skipped/, "mixed: a skip from another repository is not counted");
    // A repeat a reply in this run already skipped is not put in front of him again.
    const later = JSON.parse(buildSolSkipPayload({ record: rec9, numbers: [3], pullRequest: 2200, pullRequestUrl: "https://github.com/croprxsolutions/CRX_Manager_V1.0/pull/2200", alreadySkipped: [1], expiresAt: iso(NOW) }));
    assert.deepEqual(later.findings.map((f) => f.n), [2, 3], "mixed: an already skipped repeat is not re-added");
    // All repeats (no NEW): unchanged, only what was asked.
    const allSame = { ...rec9, findings: rec9.findings.slice(0, 2) };
    assert.doesNotMatch(shownFor[reqFor(allSame, [1])], /already skipped|Finding 2 of/, "all repeats: the request is unchanged");
  }

}

console.log("sol-accept-lib.test.mjs: all assertions passed");
