// Final Opus review record (ship.md › Final Opus review; Mason, 2026-12-13 pilot). NOTICE ONLY, read BEFORE
// a staging merge by `npm run pr-readiness` and by both merge gates' allow-point notices (pr-merge-guard.mjs
// for Claude, production-action-guard.mjs for Codex). The gates pass only what they already hold in memory
// (description, head, branch, author, file list): no Git call, no extra GitHub call. Readiness adds two hints the
// gates do not read: commit messages, and this computer's Opus clean receipt (left by a clean Opus 5.5 base-main or
// base-staging run on that commit, whatever its effort, so it can only fail to corroborate, never prove).
// It reads plain column-one lines only, never the meaning of prose: a CLEAN record with `findings: none` is the one
// silent result, and every SETTLED record is a check-by-hand notice. It cannot prove a review ran or who wrote the
// code, never changes a gate's decision (a later check may still refuse), and its silence is not permission. It
// never repeats the PR's own text.
import { TAHA_LOGIN } from "./taha-lane-lib.mjs";

// The pilot covers Mason's own PRs; an author known to be someone else is out of scope.
const MASON_LOGIN = "masonwells1";
// As taha-lane-lib.mjs: a file list this long may have been cut short.
const MAX_FILES = 250;
// Small, fixed bounds keep the parse cheap inside a merge hook's time budget (recent descriptions are under 7,000
// characters); anything bigger is not read and gets the notice.
const MAX_BODY = 20_000;
const MAX_PROOF_LINES = 60;
const MAX_LINE = 4_000;

// ship.md Step 6 "docs only" (every file `*.md` or under `docs/`), minus agent guidance and tooling.
const AGENT_SURFACE_RE = /(?:^|\/)(?:\.claude|\.codex|\.agents|\.github|\.husky)\/|(?:^|\/)(?:AGENTS|CLAUDE|SKILL)\.md$/i;
export function isPureDocsPath(file) {
  const f = String(file || "").replace(/\\/g, "/");
  return Boolean(f) && (/\.md$/i.test(f) || f.startsWith("docs/")) && !AGENT_SURFACE_RE.test(f);
}

const MODEL = String.raw`(?:codex|terra|luna|sol|astra|gpt[-\w.]*)`;
// Explicit authorship wording only ("built by Terra", "Codex wrote", "Co-Authored-By: Codex"); naming a reviewer
// ("Luna round 1", "Sol findings", "terra-build skill") is not a hint.
const AUTHORSHIP_RE = new RegExp(String.raw`\b(?:built|written|authored|coded|implemented|generated)\s+(?:by|with|using)\s+${MODEL}\b`
  + String.raw`|\b${MODEL}(?: (?:built|wrote|authored|implemented|coded|build)|-(?:built|written|authored))\b`
  + String.raw`|^[ \t]*(?:builder|co-authored-by)[ \t]*:[ \t]*(?:claude[ \t]*\+[ \t]*)?${MODEL}\b`, "im");
// The only builder values ship.md allows. `Unknown` takes the full review; anything else is unreadable.
const BUILDERS = new Set(["Claude only", "Unknown", ...["Terra", "Luna", "Sol", "Astra", "GPT"].flatMap((m) => [`Codex ${m}`, `Claude + Codex ${m}`])]);
// The one record shape ship.md gives; every field is required and these are exact.
export const REQUIRED_FIELDS = Object.freeze({
  model: "claude-opus-5-5",
  effort: "high",
  scope: "whole PR diff vs origin/staging",
  unresolved: "none",
});
const KEYS = ["head", "model", "effort", "scope", "verdict", "findings", "unresolved"];
const KEY_RE = new RegExp(`^ ?(${KEYS.join("|")}): `);
// Any code block, HTML comment or <pre> marker, anywhere on a line (blockquotes and longer fences included).
const HIDING_RE = /```|~~~|<!--|-->|<\/?pre\b/i;
// A complete HTML comment (no nested marker) before `## Proof`, like the PR template's, is dropped unread; one
// holding a record label, heading or code marker is ambiguous and stays, so it still warns.
const COMMENT_RE = /<!--((?:(?!<!--|-->)[\s\S])*)-->/g;
const NOT_ORDINARY_RE = /```|~~~|<\/?pre\b|^[ \t]*#|builder[ \t]*:|final opus review/im;
const PROOF_HEADING_RE =/^ {0,3}#+[ \t]*proof[ \t#]*$/i;
const SETTLED_CHECK = "it says SETTLED, so before merging the lander checks each finding's settlement (fixed, refuted with evidence, or a follow-up home) against the review's real output, and for a trusted frozen-diff fallback that its saved evidence is complete; nothing may stay open";

/** Values of lines that begin `Label:` in column one (malformed ones too, so a duplicate is never missed). */
const labelled = (lines, label) => lines.filter((l) => l.startsWith(`${label}:`)).map((l) => l.slice(label.length + 1).trim());

/** The one `## Proof` section's lines, or a fixed reason it cannot be read safely. */
export function proofLines(body) {
  const text = String(body || "");
  if (text.length > MAX_BODY) return { problem: "the description is too long to check, so the record was not read" };
  const lines = text.split("\n").map((l) => l.replace(/\r$/, ""));
  const headings = lines.flatMap((l, i) => (PROOF_HEADING_RE.test(l) ? [i] : []));
  if (headings.length !== 1) return { problem: headings.length ? "the description has more than one Proof heading" : "the description has no `## Proof` section" };
  const at = headings[0];
  if (lines[at].trimEnd() !== "## Proof") return { problem: "the Proof heading is not exactly `## Proof`" };
  const end = lines.findIndex((l, i) => i > at && /^##?[ \t]/.test(l));
  const section = lines.slice(at + 1, end === -1 ? undefined : end);
  // Examples hide in code blocks and HTML comments; this never parses them, it just will not trust a Proof near one.
  // Only the section is ever read for records, so dropping an ordinary comment above it can never add evidence.
  const before = lines.slice(0, at).join("\n").replace(COMMENT_RE, (c, inner) => (NOT_ORDINARY_RE.test(inner) ? c : ""));
  if (HIDING_RE.test(before) || section.some((l) => HIDING_RE.test(l))) {
    return { problem: "the description has a code block or HTML comment in `## Proof`, or before it a code block or an HTML comment that is unclosed or holds a heading, code or record label, so its lines could be examples: keep `## Proof` plain text" };
  }
  if (section.length > MAX_PROOF_LINES) return { problem: "`## Proof` is too long to check, so the record was not read" };
  return { lines: section };
}

/** Parses `head: <sha> | model: … | …` into fields (a `|` not followed by a field name stays in the value); null when malformed or a key repeats. */
export function parseRecord(line) {
  const parts = [];
  for (const piece of String(line).split("|")) {
    if (KEY_RE.test(piece) || !parts.length) parts.push(piece);
    else parts[parts.length - 1] += `|${piece}`;
  }
  const fields = {};
  for (const part of parts) {
    const m = KEY_RE.exec(part);
    if (!m || m[1] in fields) return null;
    fields[m[1]] = part.slice(m[0].length).trim();
  }
  return fields;
}

// What is wrong with a parsed record, as fixed phrases (never the PR's own words). Literal comparisons only.
function recordProblems(fields, head) {
  const problems = [];
  if (!/^[0-9a-f]{40}$/i.test(fields.head ?? "")) problems.push("its `head` is not a full 40-character commit");
  else if (fields.head.toLowerCase() !== head) problems.push("its `head` is not the PR's current head, so commits after the reviewed one were not reviewed; a code change needs a fresh review, and if every later commit is docs-only, keep the reviewed commit in `head` and say why in Proof (never record the newer head as reviewed)");
  for (const [key, want] of Object.entries(REQUIRED_FIELDS)) {
    if (fields[key] !== want) problems.push(`its \`${key}\` is not \`${want}\``);
  }
  const findings = fields.findings ?? "";
  if (!findings) problems.push("it has no `findings` field");
  else if (fields.verdict === "CLEAN" && findings !== "none") problems.push("it says CLEAN but `findings` is not `none`");
  else if (fields.verdict === "SETTLED" && findings === "none") problems.push("it says SETTLED but `findings` is `none`");
  if (fields.verdict !== "CLEAN" && fields.verdict !== "SETTLED") problems.push("its `verdict` is not `CLEAN` or `SETTLED`");
  return problems;
}

/**
 * Pure verdict. `files`: the PR's changed files (strings, or entries with filename and previous_filename),
 * null when unread. `author`: the PR author's login. `commits` and `cleanReceipt(sha)` are readiness-only hints.
 * Returns { status, problems }: "taha", "not-mason", "docs-only", "claude-only" or "recorded" (silent), "verify" (a
 * SETTLED record: check by hand) or "warn".
 */
export function finalOpusReviewProblems({ body, headSha, headRefName, author, files, commits, cleanReceipt }) {
  const login = String(author || "").trim().toLowerCase();
  if (login === TAHA_LOGIN) return { status: "taha", problems: [] };
  if (login && login !== MASON_LOGIN) return { status: "not-mason", problems: [] };
  // A rename counts by both names, so moving code into docs/ is not "docs only".
  const paths = Array.isArray(files) ? files.flatMap((f) => (typeof f === "string" ? [f] : [f?.filename, ...(f?.previous_filename ? [f.previous_filename] : [])])) : null;
  if (!paths?.length || paths.some((f) => !f) || files.length >= MAX_FILES) {
    return { status: "warn", problems: ["the PR's file list was not read in full, so whether it needs the final Opus review is unknown"] };
  }
  if (paths.every(isPureDocsPath)) return { status: "docs-only", problems: [] };
  const proof = proofLines(body);
  if (proof.problem) return { status: "warn", problems: [proof.problem] };
  const builders = labelled(proof.lines, "Builder");
  if (builders.length > 1) return { status: "warn", problems: ["`## Proof` has more than one `Builder:` line"] };
  // The builder line comes first, so a later heading the section cut missed cannot supply it.
  if (builders.length && !proof.lines.find((l) => l.trim())?.startsWith("Builder:")) {
    return { status: "warn", problems: ["the `Builder:` line is not the first line of `## Proof`"] };
  }
  const builder = builders[0] ?? "";
  const records = labelled(proof.lines, "Final Opus review");
  if (builder === "Claude only") {
    if (records.length) return { status: "warn", problems: ["`Builder:` says Claude only but `## Proof` also has a `Final Opus review:` line: settle which is true (a mistaken Claude-only line becomes `Unknown` or the Codex builder, and the review is then checked)"] };
    // A branch name or commit text is a hint, never proof either way.
    const hints = [];
    if (/^codex\//i.test(String(headRefName || ""))) hints.push("the branch name starts with codex/");
    if ((Array.isArray(commits) ? commits : []).some((c) => AUTHORSHIP_RE.test(`${c?.messageHeadline ?? ""}\n${c?.messageBody ?? ""}`.slice(0, MAX_LINE)))) hints.push("a commit message says a Codex model built or wrote code");
    return hints.length
      ? { status: "warn", problems: [`\`Builder:\` says Claude only, but ${hints.join(" and ")}: verify that no Codex-written code remains in the final diff and record that evidence in Proof (never relabel the builder or invent a review; if it cannot be verified, use \`Builder: Unknown\` and get the review)`] }
      : { status: "claude-only", problems: [] };
  }
  // Codex, mixed or unknown authorship: the review is needed.
  const problems = [];
  if (!BUILDERS.has(builder)) problems.push(builder ? "the `Builder:` line is not exactly `Claude only`, `Unknown`, `Codex <model>` or `Claude + Codex <model>`, so authorship is unknown and the review is needed" : "`## Proof` has no column-one `Builder:` line, so authorship is unknown and the review is needed");
  if (records.length !== 1) {
    problems.push(records.length ? "`## Proof` has more than one `Final Opus review:` line" : "`## Proof` has no column-one `Final Opus review:` line");
    return { status: "warn", problems };
  }
  const fields = records[0].length > MAX_LINE ? null : parseRecord(records[0]);
  if (!fields) return { status: "warn", problems: [...problems, "the `Final Opus review:` line is not in the `field: value | …` shape ship.md gives (or repeats a field, or is too long: keep `findings` short and link the details)"] };
  const head = String(headSha || "").toLowerCase();
  problems.push(...recordProblems(fields, head).map((p) => `the \`Final Opus review:\` line: ${p}`));
  if (problems.length) return { status: "warn", problems };
  if (fields.verdict === "SETTLED") return { status: "verify", problems: [`the \`Final Opus review:\` line: ${SETTLED_CHECK}`] };
  if (typeof cleanReceipt === "function" && cleanReceipt(head) !== true) {
    return { status: "warn", problems: ["no clean Opus receipt for the head in this checkout's git folder, so CLEAN could not be corroborated here; if the review ran in another clone or computer, its saved terminal output showing `Base-staging review decision: CLEAN` and its matching per-run capture (`Frozen HEAD` this head, the same `Merge-base`) are needed, otherwise run a fresh review (a receipt would not prove it either)"] };
  }
  return { status: "recorded", problems: [] };
}

/** The same verdict, never throwing: an unexpected error becomes a warning. */
export function finalOpusReviewCheck(input) {
  try { return finalOpusReviewProblems(input); } catch {
    return { status: "warn", problems: ["the record could not be checked"] };
  }
}

/** The stderr notice for a check result; empty when there is nothing to say. */
export function finalOpusWarning(label, number, result) {
  const problems = result?.problems;
  if (!problems?.length) return "";
  const pr = Number.isInteger(Number(number)) ? `#${Number(number)}` : "this PR";
  const kind = result.status === "verify" ? "FINAL OPUS REVIEW CHECK BY HAND" : "FINAL OPUS REVIEW WARNING";
  return `${label}: ${kind} for ${pr} (ship.md › Final Opus review; notice only, nothing was refused for it, and a later check may still refuse the merge): `
    + `${problems.join("; ")}. The PR description is self-reported, so this cannot prove a review ran, and no notice is not permission to land.\n`;
}
