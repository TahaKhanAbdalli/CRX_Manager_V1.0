import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useIdempotencyKey } from '../hooks/useIdempotencyKey';
import { assertRpcResult } from '../lib/db';

/**
 * F1 — the idempotency key must outlive the result check.
 *
 * A mutating RPC's reply is only known-good once assertRpcResult has accepted it.
 * Retiring the key before that check means an AMBIGUOUS reply — an empty (null)
 * success payload after the server may already have committed — leaves the user's
 * retry travelling under a FRESH key, which the server cannot replay, so the work
 * is applied twice (a duplicate invoice, a double-allocated payment, a double credit).
 *
 * Part 1 proves the semantics on the real hook + the real assertRpcResult.
 * Part 2 is a repo-wide guard so the ordering cannot silently regress.
 *
 * KNOWN LIMITS OF THIS FILE — stated rather than papered over, because a guard that
 * is trusted beyond its reach is worse than one whose blind spots are written down
 * (all three raised by the Codex gpt-5.6-sol review of this change, 2026-09-03):
 *
 *  1. `assertRpcResult` rejects only null/undefined — it does NOT validate shape, so
 *     "the reply is verified" means "not empty", not "well-formed". A path needing a
 *     real shape check must do it itself and retire the key after it (see
 *     MonthEndClose's Array.isArray check).
 *  2. Part 2 matches on LINE ORDER and cannot bind a call, its reset and its assert to
 *     the same control-flow branch. A reset in an `else` arm whose sibling arm asserts
 *     will pass. That exact shape was a live HIGH in InvoiceDetail's edit path, and it
 *     was caught by REVIEW, not by this guard — which is why the per-RPC shape pin in
 *     src/lib/idempotencyIntentBindingMigration.test.ts also exists.
 *  3. Part 1 models the corrected call-site sequence; it does not execute any
 *     production handler, so it cannot detect branch placement or click-level
 *     rotation. Those are covered by Part 2's source checks and by driving the real
 *     screen in a browser.
 */

// ---------------------------------------------------------------------------
// Part 1 — behavioral proof, modeling the corrected call-site sequence.
// ---------------------------------------------------------------------------

type RpcReply = { data: unknown; error: unknown };

/**
 * Mirrors the fixed call-site shape used across the money screens:
 *   key -> rpc -> throw on error -> assertRpcResult -> resetKey (only now)
 */
function runCorrectedHandler(
  idem: { getKey: () => string; resetKey: () => void },
  reply: RpcReply | (() => never),
): { keyUsed: string; outcome: 'ok' | 'failed' } {
  const keyUsed = idem.getKey();
  let data: unknown;
  try {
    if (typeof reply === 'function') reply(); // transport failure
    const { data: d, error } = reply as RpcReply;
    if (error) throw error; // failure envelope
    data = d;
    assertRpcResult(data, 'create_invoice_from_order'); // ambiguous reply throws here
  } catch {
    return { keyUsed, outcome: 'failed' }; // key deliberately NOT retired
  }
  idem.resetKey(); // confirmed success only
  return { keyUsed, outcome: 'ok' };
}

describe('F1 — the key survives until the reply is confirmed', () => {
  it('transport failure: the retry reuses the same key', () => {
    const { result } = renderHook(() => useIdempotencyKey('create_invoice_from_order', 'user-1'));
    let first = '';
    let retry = '';
    act(() => {
      first = runCorrectedHandler(result.current, () => { throw new Error('Network request failed'); }).keyUsed;
    });
    act(() => { retry = result.current.getKey(); });
    expect(retry).toBe(first);
  });

  it('failure envelope: the retry reuses the same key', () => {
    const { result } = renderHook(() => useIdempotencyKey('create_invoice_from_order', 'user-2'));
    let first = '';
    let retry = '';
    act(() => {
      const r = runCorrectedHandler(result.current, { data: null, error: { message: 'permission denied' } });
      first = r.keyUsed;
      expect(r.outcome).toBe('failed');
    });
    act(() => { retry = result.current.getKey(); });
    expect(retry).toBe(first);
  });

  it('LOST RESPONSE: a null success payload keeps the key so the server can replay', () => {
    // The regression this whole change exists to prevent. The server may already have
    // committed; assertRpcResult rejects the reply; the retry MUST carry the same key.
    const { result } = renderHook(() => useIdempotencyKey('create_invoice_from_order', 'user-3'));
    let first = '';
    let retry = '';
    act(() => {
      const r = runCorrectedHandler(result.current, { data: null, error: null });
      first = r.keyUsed;
      expect(r.outcome).toBe('failed'); // assertRpcResult threw
    });
    act(() => { retry = result.current.getKey(); });
    expect(retry).toBe(first);
  });

  it('success: the key is retired, so a genuinely new invoice is a new intent', () => {
    const { result } = renderHook(() => useIdempotencyKey('create_invoice_from_order', 'user-4'));
    let first = '';
    let next = '';
    act(() => {
      const r = runCorrectedHandler(result.current, { data: 'invoice-uuid-1', error: null });
      first = r.keyUsed;
      expect(r.outcome).toBe('ok');
    });
    act(() => { next = result.current.getKey(); });
    expect(next).not.toBe(first);
  });

  it('changed intent: a different scope mints a fresh key, and returning replays the original', () => {
    const { result } = renderHook(() => useIdempotencyKey('cancel_return', 'user-5'));
    let scopeA = '';
    let scopeB = '';
    let backToA = '';
    act(() => { scopeA = result.current.getKeyFor('return-1|damaged'); });
    act(() => { scopeB = result.current.getKeyFor('return-1|wrong item'); });
    act(() => { backToA = result.current.getKeyFor('return-1|damaged'); });
    expect(scopeB).not.toBe(scopeA);
    expect(backToA).toBe(scopeA); // unresolved intent replays under its original key
  });
});

// ---------------------------------------------------------------------------
// Part 2 — repo-wide ordering guard.
// ---------------------------------------------------------------------------

/**
 * Every hit is classified by a reason that is VERIFIED FROM THE SOURCE, not merely
 * asserted in a list. Codex (LOW, 2026-09-03) noted the first version suppressed by
 * whole file, so any future bug added to an allowlisted file would have been hidden.
 * A file now only excuses the reasons it declares, and each hit must independently
 * exhibit that reason:
 *
 *  - `recovery`  — the reset sits in an `if (error)` recovery branch. Three intended
 *    flavors: `getIdempotencyMismatchResult` returned a COMMITTED receipt (the outcome
 *    is known, so the key is properly retired and the app reopens the committed record
 *    rather than duplicating it), `isDefinitiveRpcRejection` (server definitively
 *    refused, nothing committed), or `getIdempotencyBindingRejection` (the stored key
 *    is bound to a different intent/actor, or its receipt is unusable — nothing
 *    committed under it, so it must be retired for the retry to mint a fresh one).
 *    "Fixing" these breaks duplicate recovery.
 *  - `throw-on-error` — the RPC RETURNS void and is called with `.throwOnError()`, so
 *    the promise rejects on any error and the reset is only reachable on success.
 *    There is no payload to assert.
 *  - `intent-rotation` — the reset runs from a JSX `onClick`/`onChange`, deliberately
 *    minting a new key because the payload genuinely varies with what the user typed.
 *  - `supersede` — `if (lastRef.current && lastRef.current !== scope) idem.resetKeyFor(lastRef.current);`
 *    on one line: it retires the PREVIOUS attempt's key, never the one about to be sent, so
 *    going back to an older edit applies it instead of replaying a stale result (KI-11).
 */
type Reason = 'recovery' | 'throw-on-error' | 'intent-rotation' | 'supersede';

const ALLOWED_REASONS: Record<string, Reason[]> = {
  'src/components/deliveries/QuickDeliveryModal.tsx': ['recovery'],
  'src/pages/Returns.tsx': ['recovery'],
  // WP-PM-3: set_product_active's raised refusals (stale review, new blocker, inactive, access) retire the key.
  'src/pages/Products.tsx': ['recovery'],
  'src/pages/InvoiceDetail.tsx': ['recovery', 'throw-on-error'],
  // The post-call reset is throw-on-error; the one in the catch is a replay-binding batch 2
  // (20261016140000) getIdempotencyBindingRejection recovery.
  'src/pages/CycleCounts.tsx': ['throw-on-error', 'recovery'],
  // Each binding-rejection reset is the intent/actor form (replay-binding batch 2,
  // 20261016140000) inside an `if (error)` branch — verified in source, not asserted.
  'src/pages/InventoryPage.tsx': ['recovery'],
  'src/components/receiving/ReceivingLogPanel.tsx': ['recovery'],
  // Replay-binding batch 1 (20261016060000): each is `if (getIdempotencyBindingRejection(error))
  // <key>.resetKey();` inside the `if (error)` branch that then rethrows. Invoices.tsx and
  // PrepayWorkspacePanel.tsx stay pinned below for their OTHER sites; declaring 'recovery' here
  // excuses only the binding-rejection reset, which classify() verifies on its own line.
  'src/pages/PaymentHistory.tsx': ['recovery'],
  'src/components/invoices/WriteOffModal.tsx': ['recovery'],
  'src/pages/Invoices.tsx': ['recovery'],
  'src/components/prepay/PrepayWorkspacePanel.tsx': ['recovery'],
  'src/components/prepay/PrepaymentManagerPanel.tsx': ['recovery'],
  // M9 screens: the refund and returned-check dialog retires its key on an intent/actor binding refusal.
  'src/components/prepay/useRefundOrReturn.ts': ['recovery'],
  // Replay-binding batch 2 (20261016140000): the same intent/actor recovery reset at each stock
  // call site. These four stay pinned below for their OTHER sites; 'recovery' excuses only the
  // binding-rejection reset, which classify() verifies on its own line.
  // KI-11: linking to another order retires the previous attempt's key ('supersede').
  'src/pages/BlendTicketDetail.tsx': ['recovery'],  // 'supersede' went with the link flow (KI-93)
  'src/pages/QuoteBuilder.tsx': ['recovery'],
  // Replay-binding batch 3a (20261019200000): complete_delivery's intent/actor recovery reset
  // inside the `if (error)` branch that then rethrows. Deliveries.tsx stays pinned below for its
  // OTHER site; 'recovery' excuses only the binding-rejection reset, which classify() verifies on
  // its own line.
  'src/pages/Deliveries.tsx': ['recovery'],
  // Replay-binding batch 4a (20261102180000): the save's intent/actor recovery reset inside the
  // `if (error && !earlierSave)` branch that then rethrows; the other reset is throw-on-error.
  'src/pages/FieldApplicationInvoice.tsx': ['throw-on-error', 'recovery'],
  // Replay-binding batch 4a: create_rebate_claim's intent/actor recovery reset inside `if (error)`.
  'src/pages/Rebates.tsx': ['recovery'],
  // B7 close prompt (20270420170000): close_rolled_over_source's intent/actor recovery reset inside `if (error)`.
  'src/components/quotes/RolloverClosePrompt.tsx': ['recovery'],
  'src/pages/Fields.tsx': ['throw-on-error'],
  // Two DIFFERENT sites, two different reasons. The post-call reset is throw-on-error;
  // the one in the catch is a getIdempotencyBindingRejection recovery. Before that
  // marker was recognised, the recovery site was excused as 'throw-on-error' by the
  // .throwOnError() call sitting above it in the window — a correct verdict reached
  // for the wrong reason, which is the laundering this per-site scheme exists to stop.
  'src/pages/VendorBillDetail.tsx': ['throw-on-error', 'recovery'],
  'src/pages/SupplierPricing.tsx': ['intent-rotation'],
  // JobDetail's Save as Recipe button deliberately rotates intent when it opens its modal
  // (Codex round-5). Its save/complete/assign keys are payload-scoped since KI-11 (2026-11-02).
  'src/pages/JobDetail.tsx': ['intent-rotation'],
  // Fix Delivery's lost-reply replay (#1421): a getIdempotencyBindingRejection recovery reset inside
  // `if (error)`; the success reset follows assertRpcResult.
  'src/components/deliveries/FixDeliveryModal.tsx': ['recovery'],
};

/**
 * Files the scanner still flags, each with its reason written at its entry below.
 *
 * KI-11 (2026-11-02) closed every remaining live reset-before-assert site: each now
 * keys its request by the record and exact payload it sends (getKeyFor with a
 * fingerprintIntentPayload scope, or the record id) and retires that key only after
 * assertRpcResult accepts the reply. The three entries left are code the scanner
 * cannot read correctly, not defects.
 *
 * Do NOT add a file here to make the suite pass. An entry means "the scanner flags it
 * and the reason is written down" — if that is not true, fix the site instead.
 */
/**
 * IDENTITY-PINNED, not count-pinned and not file-exempted.
 *
 * Round 3 replaced whole-file exemptions with a per-file COUNT, because an exemption
 * cannot fail — a new defect in a listed file was absorbed silently while reading as
 * coverage. Round 4 showed the count is still too weak: cardinality alone lets a real
 * defect be SWAPPED IN as an existing one is removed, and the total never moves
 * (Codex round-4 MEDIUM). Each file is therefore pinned to the sorted list of the
 * RESET IDENTIFIERS the scanner finds in it. Adding, removing, or substituting a site
 * changes that list and fails the guard.
 *
 * RESIDUAL, stated rather than implied: the identifier is the key's own name, so two
 * distinct sites that call the SAME key's reset are not told apart, and a swap between
 * them would still pass. Narrowing that further needs an AST, not a line scan.
 */
const KNOWN_UNFIXED_SITES: Record<string, string[]> = {
  // OrderDetail and DeliveryDetail left this list in replay-binding batch 3b (20261019235000):
  // void_order, cancel_delivery and void_delivery are now bound to the exact request on the
  // server and keyed per (record, reason) on the screen, so each reset follows its verified reply.
  // ALIASED-RESET CLASS, invisible until this guard learned to resolve destructured
  // names. Both sites were real; BOTH are now fixed, and ONE still appears here.
  //
  // The plain reset-before-assert on save_customer was reordered and left this list.
  // The remaining entry is the route-changed-mid-flight branch, which returns quietly
  // rather than asserting (throwing into a customer that is no longer on screen would
  // be worse than the bug). It now applies assertRpcResult's own emptiness test inline
  // — `!error && data != null` — so an ambiguous reply keeps its key. This scanner
  // reports LINE ORDER only, so an inline test it cannot read still reads as a hit.
  // The site is pinned so the scan stays honest, and its fix is separately bound by
  // 'the route-changed branch releases the key only for a non-empty reply' below:
  // deleting the emptiness test fails that test, not this pin.
  'src/pages/CustomerDetail.tsx': ['resetSaveCustomerIdempotencyKey'],
  // The scanner flags ManualTicketCreate's reset after a definitive rejection.
  // This branch checks !lookup.data to confirm the ticket does not exist.
  'src/components/blendtickets/ManualTicketCreate.tsx': ['resetCreateKey'],
};
const KNOWN_UNFIXED = new Set(Object.keys(KNOWN_UNFIXED_SITES));

// The repo-wide checks classify every reset in a file against the same `lines` array.
// Re-masking the prefix for each reset made those checks quadratic in file length and
// pushed them past Vitest's timeout on slower machines (Codex App, PR #687), so the mask is
// computed once per array and reused.
const maskedLinesCache = new WeakMap<string[], string[]>();

function maskedLinesOf(lines: string[]): string[] {
  let masked = maskedLinesCache.get(lines);
  if (!masked) {
    masked = maskNonCode(lines.join('\n')).split('\n');
    maskedLinesCache.set(lines, masked);
  }
  return masked;
}

/** Classify one hit from the surrounding source, or null if nothing excuses it. */
function classify(lines: string[], lineNo: number): Reason | null {

  // Every window below reads MASKED source (CodeRabbit, PR #638, two reviews). The
  // per-line stripNoise() cannot see a multi-line block comment, a regex literal, or a
  // template literal that spans lines, so any of them could supply a recovery marker,
  // `.throwOnError()` or `onClick=` and excuse a reset with no executable guard.
  // maskNonCode() masks all of them across the whole source, so a block or template
  // opened above a window still counts. It keeps newlines, so masked[i] is still source
  // line i + 1. Only lines up to the reset are read below, and those are the same whether
  // the whole file or just its prefix is masked, so each file is masked once.
  const masked = maskedLinesOf(lines);
  const above = masked.slice(Math.max(0, lineNo - 9), lineNo - 1).join('\n');
  const callWindow = masked.slice(Math.max(0, lineNo - 16), lineNo - 1).join('\n');

  // A recovery marker only excuses this reset if it is in the SAME branch. A
  // recovery branch always exits with `throw` or `return`, so any such exit between
  // the marker and the reset proves the reset is in a DIFFERENT branch and the marker
  // is merely nearby. Without this, the correct recovery reset in QuickDeliveryModal
  // laundered the buggy one ~11 lines below it (Codex round-3 MEDIUM).
  //
  // This is a TEXTUAL heuristic over fixed windows, not a parser (Codex round-4
  // MEDIUM). `exitsBranch` recognises only a line STARTING with `throw` or `return`:
  // it does not read braces, `else`, an inline exit later in a line, a `break`, a
  // `continue`, or a helper that throws on the caller's behalf. So it can still
  // launder across sibling branches, and it can refuse a genuinely safe reset that
  // happens to follow an early-exit error branch. It narrows the laundering hole; it
  // does not close it. A real fix is an AST walk.
  const lastIndexMatching = (arr: string[], re: RegExp): number => {
    for (let i = arr.length - 1; i >= 0; i -= 1) if (re.test(arr[i])) return i;
    return -1;
  };
  const exitsBranch = (arr: string[], from: number): boolean =>
    arr.slice(from + 1).some((l) => /^\s*(throw|return)\b/.test(l));

  // `getIdempotencyBindingRejection` is the THIRD recovery flavor (added with the
  // Section 9 / inventory scoping work): the server refused because the stored key
  // is bound to a different intent, actor, or an unusable receipt
  // (IDEMPOTENCY_INTENT_MISMATCH / ACTOR_MISMATCH / RESULT_INVALID / RECEIPT_MISSING —
  // see getIdempotencyBindingRejection in src/lib/idempotency.ts). Nothing committed
  // under that key, so retiring it is the correct recovery: the retry mints a fresh
  // one. Leaving it unrecognised reported four correct sites as defects.
  const RECOVERY_MARKER =
    /getIdempotencyMismatchResult|isDefinitiveRpcRejection|getIdempotencyBindingRejection|committed[A-Za-z]*(Id|Result)/;
  // The predicate receives the caught RPC value directly. Restrict it to one
  // identifier so a nested reset (including an aliased reset function) cannot
  // make an unsafe reset look like recovery.
  const RECOVERY_ERROR_VALUE = /[A-Za-z_$][\w$]*/;
  const SAME_LINE_RECOVERY_GUARD =
    new RegExp(
      `^\\s*if\\s*\\(\\s*(?:getIdempotencyMismatchResult|isDefinitiveRpcRejection|getIdempotencyBindingRejection)\\s*\\(\\s*${RECOVERY_ERROR_VALUE.source}\\s*\\)\\s*\\)\\s*\\{?\\s*(?:[A-Za-z_$][\\w$]*\\.)?resetKey(?:For)?\\s*\\([^)]*\\)\\s*;?\\s*\\}?\\s*$`,
    );

  // A marker on the RESET'S OWN LINE — `if (marker(error)) idem.resetKeyFor(scope);` —
  // is the strongest same-branch evidence available: there is no room between the two
  // for a branch to open or close, so exitsBranch has nothing to rule out. classify()
  // read only the lines ABOVE the reset, so this single-line guard form was
  // unclassifiable and every instance of it read as a defect.
  const cleanSelf = masked[lineNo - 1] ?? '';
  if (SAME_LINE_RECOVERY_GUARD.test(cleanSelf)) return 'recovery';
  if (/^\s*if\s*\(\s*([\w$]+)\.current\s*&&\s*\1\.current\s*!==\s*[\w$]+\s*\)\s*[\w$]+\.resetKeyFor\(\s*\1\.current\s*\)\s*;?\s*$/.test(cleanSelf)) {
    return 'supersede';
  }

  const aboveLines = above.split('\n');
  const markerIdx = lastIndexMatching(aboveLines, RECOVERY_MARKER);
  if (markerIdx >= 0 && !exitsBranch(aboveLines, markerIdx)) return 'recovery';

  // Same rule for fire-and-forget: an exit between the call and the reset means they
  // are not the same statement sequence.
  const callLines = callWindow.split('\n');
  const throwIdx = lastIndexMatching(callLines, /\.throwOnError\(\)/);
  if (throwIdx >= 0 && !exitsBranch(callLines, throwIdx)) return 'throw-on-error';

  // INTENT ROTATION — a reset inside a JSX handler that OPENS a dialog, deliberately
  // minting a new key because the payload varies with what the user is about to type.
  //
  // The window was four lines, which missed a handler whose body carries a comment or
  // an early-return guard: JobDetail's Complete Job button opens its onClick eight
  // lines above the reset and was therefore pinned as a defect it is not (Codex
  // round-5 MEDIUM). Widened to 14 — but widening alone would let a reset that
  // genuinely follows a mutating call be excused just because a handler opened
  // earlier, so the window must ALSO be free of a mutating call between the handler
  // and the reset.
  //
  // GAP, stated (Codex round-6 MEDIUM): the mutating-call list below omits `.insert()`
  // and `.upsert()`, which therefore neither block this excuse nor set the scanner's
  // CALL state. Comment and string text no longer excuses a hit: this window, like the
  // two above, is read from the masked source built at the top of classify().
  const rotationLines = masked.slice(Math.max(0, lineNo - 15), lineNo);
  const handlerIdx = lastIndexMatching(rotationLines, /onClick=|onChange=/);
  if (handlerIdx >= 0) {
    const between = rotationLines.slice(handlerIdx + 1);
    const mutatesBetween = between.some((l) =>
      /\.rpc\(|functions\.invoke\(|\.update\(|\.delete\(/.test(l),
    );
    if (!mutatesBetween) return 'intent-rotation';
  }
  return null;
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry)) out.push(full);
  }
  return out;
}

const TOKEN = /resetKey\(\)|resetKeyFor\(|assertRpcResult|checkMutationResult|\.rpc\(|\.update\(|\.delete\(|functions\.invoke\(/;
const RESET = /resetKey\(\)|resetKeyFor\(/;
const ASSERT = /assertRpcResult|checkMutationResult/;

/**
 * Remove line comments and string/template literals before token matching.
 *
 * The scan read RAW lines, so any COMMENT or STRING containing `assertRpcResult`
 * between a real RPC call and an early reset flipped the scanner's state to ASSERT and
 * the reset went unreported — hiding a genuine defect in an unpinned file entirely, and
 * doing it in the one place a developer is most likely to write that word: a comment
 * explaining the assert (Codex round-5 MEDIUM).
 *
 * NOT HANDLED, stated rather than fixed (rounds 5–6) — closing these needs a real
 * tokenizer, and that belongs to the OWED aliased-reset sweep, not to this PR:
 *  - a multi-line block comment between a call and a reset can still mask it;
 *  - a whole TEMPLATE LITERAL is removed including its `${…}` interpolations, so a
 *    reset executed inside one is invisible, and a multi-line template body still
 *    reads as code because stripping is line-based;
 *  - findResetBeforeAssert() discovers aliases from its masked lines, and classify() reads
 *    its windows through maskNonCode(); neither lets comment or string text invent one.
 */
function stripNoise(line: string): string {
  return line
    .replace(/'(?:[^'\\]|\\.)*'/g, "''")
    .replace(/"(?:[^"\\]|\\.)*"/g, '""')
    .replace(/`(?:[^`\\]|\\.)*`/g, '``')
    .replace(/\/\*.*?(?:\*\/|$)/g, '')
    .replace(/\/\/.*$/, '');
}

/**
 * Blank out comments ONLY, keeping string literals intact and byte offsets valid.
 *
 * The aliased-reset pins below locate a call by its RPC NAME — `.rpc('save_quote'` — so
 * they cannot use a stripper that blanks strings; that would erase the very token they
 * search for. They still must not be satisfiable by prose, which is what this removes.
 * Quotes are tracked (not blanked) so a `//` inside a string is not mistaken for the
 * start of a comment.
 *
 * NOT HANDLED, stated rather than fixed (gpt-5.6-sol round 4, which exercised these
 * directly). This is a scanner, not a TypeScript lexer:
 *  - a REGEX LITERAL containing a quote — `const p = /['"]/;` — opens a false string
 *    state, so a comment on the following line survives;
 *  - a `//` inside a template literal's `${...}` interpolation survives, because the
 *    whole template is copied without parsing the interpolation;
 *  - strings are deliberately KEPT (the pins locate a call by its RPC name), so three
 *    ordinary string constants naming the call, the assert and the reset would still
 *    satisfy all three offsets.
 *
 * So this raises the bar from "any comment satisfies the pin" to "only a contrived
 * regex/template construct or a deliberate set of string constants does". It is not
 * proof of executable order — that needs the TypeScript AST, which belongs to its own
 * change rather than to this one. The behavioural tests in QuoteBuilder.test.tsx and
 * CustomerDetail.test.tsx are what actually prove the ordering; these pins exist to
 * make a silent revert loud.
 */
function stripCommentsOnly(code: string): string {
  let out = '';
  let i = 0;
  while (i < code.length) {
    const c = code[i];
    const next = code[i + 1];
    if (c === '/' && next === '/') {
      while (i < code.length && code[i] !== '\n') {
        out += ' ';
        i += 1;
      }
      continue;
    }
    if (c === '/' && next === '*') {
      const close = code.indexOf('*/', i + 2);
      const end = close === -1 ? code.length : close + 2;
      for (; i < end; i += 1) out += code[i] === '\n' ? '\n' : ' ';
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      out += c;
      i += 1;
      while (i < code.length && code[i] !== c) {
        if (code[i] === '\\') {
          out += code.slice(i, i + 2);
          i += 2;
          continue;
        }
        out += code[i];
        i += 1;
      }
      if (i < code.length) {
        out += c;
        i += 1;
      }
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

/**
 * Mask everything that is not executable code, for classify()'s look-back windows.
 *
 * Comments, string contents, template-literal text and regex-literal bodies become spaces.
 * Newlines are kept, so line i of the result is still line i of the input. Unlike
 * stripCommentsOnly() and the per-line stripNoise(), this tracks all four across lines, so
 * a regex literal on the line above a reset, or a template literal spanning several
 * lines, cannot supply the text classify() accepts as evidence (CodeRabbit, PR #638).
 * A template's `${…}` interpolation is code and stays visible. A quote that is not closed
 * on its own line ends at the line break, so JSX text such as `Don't` cannot mask the
 * lines after it.
 *
 * A `/` opens a regex only where an expression can start: at the beginning, after one of
 * `( , = : [ ! & | ? { ; + - * % ~ ^`, after `=>`, or after a keyword such as `return`.
 * A word whose nearest non-space character before it is `.` is a property name, not a keyword,
 * so `obj.return / 2` and `obj?.typeof / 2` stay division (CodeRabbit, PR #668).
 * Anywhere else it is division, and so is a candidate that reaches a line break before its
 * closing `/`. A `)` counts only when it closes an `if`, `for` (including `for await`), `while`, `switch` or `catch`
 * head — never a method named like one, such as `helpers.if(a)` — so a regex written as a control
 * statement's BODY is masked while division after an ordinary `)` is not (CodeRabbit, PR #638). This is still a scanner, not a TypeScript lexer:
 * a `}` counts only when it closes a statement block (#686); a regex written after `]`, `<` or any
 * other `}` is read as division and its text stays visible, as it always was, and a `//` inside JSX text still masks the rest of its line.
 */
function maskNonCode(code: string): string {
  let out = '';
  let i = 0;
  const keep = (n = 1) => {
    out += code.slice(i, i + n);
    i += n;
  };
  const blank = () => {
    out += code[i] === '\n' ? '\n' : ' ';
    i += 1;
  };

  // A `)` precedes a regex only when it closes a CONTROL statement's head, as in
  // `if (ready) /re/.test(v)`; after any other `)` the next `/` is division. Track which
  // `(` opened such a head and where its matching `)` landed in `out`.
  const controlHead: boolean[] = [];
  let controlCloseAt = -1;
  // Same for `{`: a statement block's `}` ends a statement, so a regex may follow it (#686);
  // any other `}` (object literal, method or arrow body) ends an operand and keeps division.
  const blockBrace: boolean[] = [];
  let blockCloseAt = -1;
  const functionDeclHead: boolean[] = [];
  let functionDeclCloseAt = -1;
  // Where the closing `/` of the most recent masked regex literal landed in `out`.
  let regexCloseAt = -1;

  // The identifier ending at or before `end` in `out` (whitespace skipped), and the index just
  // before it.
  function wordBefore(end: number): [string, number] {
    let j = end;
    while (j >= 0 && /\s/.test(out[j])) j -= 1;
    let k = j;
    while (k >= 0 && /[\w$]/.test(out[k])) k -= 1;
    return [out.slice(k + 1, j + 1), k];
  }

  // True when the identifier just after index `before` is a property NAME, such as the
  // `return` in `obj.return` or `obj?.return`, rather than a keyword: the nearest
  // non-space character before it is `.` (CodeRabbit, PR #668).
  function isPropertyName(before: number): boolean {
    let m = before;
    while (m >= 0 && /\s/.test(out[m])) m -= 1;
    return out[m] === '.';
  }

  function opensControlHead(): boolean {
    const [word, before] = wordBefore(out.length - 1);
    // `helpers.if(…)` is a method call, not an `if` head.
    if (isPropertyName(before)) return false;
    // `for await (…)` opens a `for` head; a bare `await (…)` does not.
    if (word === 'await') return wordBefore(before)[0] === 'for';
    return /^(if|for|while|switch|catch)$/.test(word);
  }

  // True when a statement can start just after index `end`: at the beginning, or after `;`,
  // `}` or a `{` that is not a template's `${`.
  function statementStartsAfter(end: number): boolean {
    let j = end;
    while (j >= 0 && /\s/.test(out[j])) j -= 1;
    return j < 0 || out[j] === ';' || out[j] === '}' || (out[j] === '{' && out[j - 1] !== '$');
  }

  // A `(` opens a function DECLARATION's parameters (`function f(`, `async function* f(`,
  // `export default function f(`) when `function` starts a statement; its body is a block.
  // A function expression (`x = function f() {} / 2`) is an operand, so it is not one.
  function opensFunctionDeclHead(): boolean {
    const [name, beforeName] = wordBefore(out.length - 1);
    if (!name) return false;
    // `export default function (` is the one anonymous declaration.
    const anonymous = name === 'function';
    let m = beforeName;
    while (m >= 0 && /[\s*]/.test(out[m])) m -= 1;
    let [word, before] = anonymous ? [name, beforeName] : wordBefore(m);
    if (word !== 'function') return false;
    let sawDefault = false;
    for (;;) {
      [word, m] = wordBefore(before);
      if (!/^(async|export|default)$/.test(word)) break;
      sawDefault ||= word === 'default';
      before = m;
    }
    return (!anonymous || sawDefault) && statementStartsAfter(before);
  }

  // A `{` opens a statement block only at a statement start, after a control head's or a
  // function declaration's `)`, or after else/do/try/finally or a binding-less `catch`.
  // shortcut: class bodies, labelled blocks and a statement after a line with no `;` (ASI)
  // are not tracked, so a regex after their `}` still reads as division; a real lexer is the upgrade.
  function opensBlock(): boolean {
    let j = out.length - 1;
    while (j >= 0 && /\s/.test(out[j])) j -= 1;
    if (statementStartsAfter(j)) return true;
    if (out[j] === ')') return controlCloseAt === j || functionDeclCloseAt === j;
    const [word, before] = wordBefore(j);
    return /^(else|do|try|finally|catch)$/.test(word) && !isPropertyName(before);
  }

  function regexCanStart(): boolean {
    let j = out.length - 1;
    while (j >= 0 && /\s/.test(out[j])) j -= 1;
    if (j < 0) return true;
    if (out[j] === '>') return out[j - 1] === '=';
    if (out[j] === ')') return controlCloseAt === j;
    if (out[j] === '}') return blockCloseAt === j;
    // A `/` in `out` is a division operator (comments are blanked), so a regex may follow it
    // (`value / /re/.test(v)`, CodeRabbit, PR #697) — unless it is the closing `/` of a masked
    // regex literal with no flags, which ends an operand (`/x/ / 2`).
    if (out[j] === '/') return regexCloseAt !== j;
    // An exact `++` or `--` right before `/` ends a postfix operator (`count++ / 2`), so the
    // `/` is division (CodeRabbit, PR #690). A third one (`count+++ /re/`) is binary, so a
    // regex can start (CodeRabbit, PR #696).
    if ((out[j] === '+' || out[j] === '-') && out[j - 1] === out[j] && out[j - 2] !== out[j]) {
      return false;
    }
    // A `!` right after an operand is TypeScript's postfix non-null assertion (`value! / 2`),
    // so the `/` is division (CodeRabbit, PR #699). After an operator, a keyword or a control
    // head it is the prefix NOT (`return ! /re/`), so a regex can start.
    if (out[j] === '!') {
      let p = j - 1;
      while (p >= 0 && (out[p] === '!' || /\s/.test(out[p]))) p -= 1;
      if (p >= 0 && (out[p] === ']' || (out[p] === ')' && controlCloseAt !== p))) return false;
      if (p >= 0 && /[\w$]/.test(out[p])) return wordAllowsRegex(p);
      return true;
    }
    if (/[(,=:[&|?{;+\-*%~^]/.test(out[j])) return true;
    return wordAllowsRegex(j);
  }

  // Whether the word ending at `j` is a keyword after which an expression (so a regex) starts.
  function wordAllowsRegex(j: number): boolean {
    let k = j;
    while (k >= 0 && /[\w$]/.test(out[k])) k -= 1;
    // `obj.return / 2` is division by a property, not a `return` statement.
    if (isPropertyName(k)) return false;
    return /^(return|typeof|case|do|else|in|of|new|delete|void|throw|yield|await|instanceof)$/.test(
      out.slice(k + 1, j + 1),
    );
  }

  // Index just past the regex literal (flags included) that starts at `start`, or -1
  // when no closing `/` appears before the line ends.
  function regexEnd(start: number): number {
    let inClass = false;
    for (let j = start + 1; j < code.length; j += 1) {
      const ch = code[j];
      if (ch === '\n') return -1;
      if (ch === '\\') {
        if (code[j + 1] === '\n') return -1;
        j += 1;
      } else if (inClass) {
        inClass = ch !== ']';
      } else if (ch === '[') {
        inClass = true;
      } else if (ch === '/') {
        let end = j + 1;
        while (end < code.length && /[a-z]/i.test(code[end])) end += 1;
        return end;
      }
    }
    return -1;
  }

  function scanTemplate(): void {
    while (i < code.length) {
      if (code[i] === '\\') {
        blank();
        if (i < code.length) blank();
      } else if (code[i] === '`') {
        keep();
        return;
      } else if (code[i] === '$' && code[i + 1] === '{') {
        keep(2);
        scanCode(true);
        if (i < code.length) keep(); // the interpolation's closing brace
      } else {
        blank();
      }
    }
  }

  // Inside an interpolation, returns at its closing brace without consuming it.
  function scanCode(inInterpolation: boolean): void {
    let depth = 0;
    while (i < code.length) {
      const c = code[i];
      const next = code[i + 1];
      if (c === '/' && next === '/') {
        while (i < code.length && code[i] !== '\n') blank();
        continue;
      }
      if (c === '/' && next === '*') {
        const close = code.indexOf('*/', i + 2);
        const end = close === -1 ? code.length : close + 2;
        while (i < end) blank();
        continue;
      }
      if (c === "'" || c === '"') {
        keep();
        while (i < code.length && code[i] !== c && code[i] !== '\n') {
          if (code[i] === '\\' && i + 1 < code.length) blank();
          blank();
        }
        if (code[i] === c) keep();
        continue;
      }
      if (c === '`') {
        keep();
        scanTemplate();
        continue;
      }
      if (c === '/' && regexCanStart()) {
        const end = regexEnd(i);
        if (end > 0) {
          const close = code.lastIndexOf('/', end - 1);
          regexCloseAt = out.length + (close - i);
          out += `/${' '.repeat(close - i - 1)}${code.slice(close, end)}`;
          i = end;
          continue;
        }
      }
      if (inInterpolation && c === '}') {
        if (depth === 0) return;
        depth -= 1;
      } else if (inInterpolation && c === '{') {
        depth += 1;
      }
      if (c === '(') {
        controlHead.push(opensControlHead());
        functionDeclHead.push(opensFunctionDeclHead());
      } else if (c === ')') {
        if (controlHead.pop()) controlCloseAt = out.length;
        if (functionDeclHead.pop()) functionDeclCloseAt = out.length;
      } else if (c === '{') {
        blockBrace.push(opensBlock());
      } else if (c === '}' && blockBrace.pop()) {
        blockCloseAt = out.length;
      }
      keep();
    }
  }

  scanCode(false);
  return out;
}

/**
 * Blank out line comments, block comments and string/template literals, replacing their
 * contents with spaces so byte offsets into the original text stay valid. A lexical guard
 * check run over the result cannot be satisfied by prose that merely QUOTES the guard.
 *
 * Unlike stripNoise this is whole-file rather than line-based, so it also removes BLOCK
 * comments — including the `*` continuation lines that a line-based filter reads as code.
 * Hoisted to module scope 2026-09-05 so the aliased-reset pins below can use it too;
 * they previously scanned raw lines and could be satisfied by a comment (gpt-5.6-sol).
 */
function stripCommentsAndStrings(code: string): string {
  let out = '';
  let i = 0;
  while (i < code.length) {
    const c = code[i];
    const next = code[i + 1];
    if (c === '/' && next === '/') {
      while (i < code.length && code[i] !== '\n') {
        out += ' ';
        i += 1;
      }
      continue;
    }
    if (c === '/' && next === '*') {
      const close = code.indexOf('*/', i + 2);
      const end = close === -1 ? code.length : close + 2;
      for (; i < end; i += 1) out += code[i] === '\n' ? '\n' : ' ';
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      out += ' ';
      i += 1;
      while (i < code.length && code[i] !== c) {
        if (code[i] === '\\') {
          out += '  ';
          i += 2;
          continue;
        }
        out += code[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      if (i < code.length) {
        out += ' ';
        i += 1;
      }
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

/**
 * Reports every reset that follows a mutating call with NO assert in between.
 *
 * STRENGTHENED 2026-09-03 (Codex MEDIUM, F1). The first version only reported a reset
 * when it also found an assert within the following 20 lines — so a reset with **no
 * assert at all** passed silently, which is precisely the shape of the live HIGH this
 * review found in InvoiceDetail's edit arm. Requiring a trailing assert made the guard
 * blind to the worst case, so that condition is gone: a reset reached from a call
 * without an intervening assert is reported, full stop.
 */
/**
 * Resets reached through a DESTRUCTURED ALIAS, e.g.
 *   const { resetKey: resetSaveQuoteIdempotencyKey } = useIdempotencyKey(...)
 *   ...
 *   resetSaveQuoteIdempotencyKey();
 *
 * The literal `resetKey()` spelling is invisible to a plain scan, which is how a live
 * `save_customer` defect at CustomerDetail.tsx:796 escaped the original 249-site sweep
 * entirely (Codex round-3 HIGH). Aliases are resolved per file and matched as well.
 *
 * NOTE (Codex round-6 MEDIUM; CodeRabbit, PR #708): findResetBeforeAssert() passes its
 * masked lines here, the same text its hit scan reads, so a comment or string containing
 * `resetKey:` cannot invent an alias. classify() masks its windows the same way.
 *
 * WHAT THIS DOES NOT CATCH (Codex round-4 MEDIUM — stated so the guard is not trusted
 * past its reach): only a DIRECT destructure in the same file, `{ resetKey: name }`.
 * A second rename of that name, a wrapper function that calls it, an alias imported
 * from another module, an optional call, computed member access, and a hook result
 * stored in a variable and passed elsewhere all remain invisible. Plain
 * `idem.resetKey()` member calls are caught by RESET regardless. Closing the rest
 * needs an AST and a resolver, not a line scan.
 */
function aliasNames(source: string): string[] {
  return [...new Set(
    [...source.matchAll(/\bresetKeyFor\s*:\s*(\w+)|\bresetKey\s*:\s*(\w+)/g)]
      .map((m) => m[1] ?? m[2])
      .filter((n): n is string => Boolean(n)),
  )];
}

function aliasResetPattern(source: string): RegExp | null {
  const names = aliasNames(source);
  if (names.length === 0) return null;
  return new RegExp(`\\b(${names.join('|')})\\s*\\(`);
}

/**
 * Identity of one flagged site: the name of the key whose reset was matched.
 *
 * Pinning cardinality alone lets a new defect be swapped in as an old one is removed
 * (Codex round-4 MEDIUM). The identifier is stable under reformatting and line moves,
 * unlike a line number, and changes when a DIFFERENT key's reset appears.
 *
 * IT IS NOT A LOGICAL SITE IDENTITY, stated (Codex round-6 MEDIUM): `foo.bar.resetKey()`
 * is attributed to `bar.resetKey`; an alias itself named `resetKey` can be counted
 * twice; and several tokens sharing one line are collected without regard to their
 * order. The sorted array is stable run-to-run, but identity and cardinality are
 * approximations.
 */
function siteIdentifiers(line: string, names: string[]): string[] {
  const clean = stripNoise(line);
  // EVERY reset on the line, not just the first. findResetBeforeAssert records one hit
  // per LINE, so returning a single identifier let a second, different reset be added
  // to an already-pinned line — real executable behaviour, no new hit, no new
  // identifier, list unchanged (Codex round-5 MEDIUM).
  const found = [...clean.matchAll(/([A-Za-z_$][\w$]*)\s*\.\s*(resetKeyFor|resetKey)\s*\(/g)]
    .map((m) => `${m[1]}.${m[2]}`);
  for (const name of names) {
    for (const _ of clean.matchAll(new RegExp(`\\b${name}\\s*\\(`, 'g'))) found.push(name);
  }
  return found.length > 0 ? found : [clean.trim().slice(0, 60)];
}

// Three repo-wide checks each call findResetBeforeAssert() on every source file, so the
// masked lines are computed once per file and shared (Codex App, PR #687).
const scannedLinesCache = new Map<string, string[]>();
// The first repo-wide check still masks every swept file once (about 0.9 s locally for
// 409 files); this bound keeps slower machines from failing on Vitest's 5 s default.
const REPO_SWEEP_TIMEOUT_MS = 30_000;

function findResetBeforeAssert(file: string): number[] {
  const source = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  // Scan the whole-file mask, as classify() does: a per-line strip cannot see a multi-line
  // comment, so its text could otherwise pose as a call followed by a reset.
  let lines = scannedLinesCache.get(file);
  if (!lines) {
    lines = maskNonCode(source).split('\n').map(stripNoise);
    scannedLinesCache.set(file, lines);
  }
  // Aliases come from the same masked lines, so a `resetKey: name` in a comment or string
  // cannot invent one (CodeRabbit, PR #708).
  const alias = aliasResetPattern(lines.join('\n'));
  const isReset = (l: string) => RESET.test(l) || (alias !== null && alias.test(l));
  const hits: number[] = [];
  let last: 'CALL' | 'ASSERT' | null = null;
  lines.forEach((line, i) => {
    if (!TOKEN.test(line) && !(alias !== null && alias.test(line))) return;
    if (isReset(line)) {
      // A reset that is NOT preceded by a verified reply is a hit, whether or not an
      // assert happens to appear later.
      if (last === 'CALL') hits.push(i + 1);
      return;
    }
    last = ASSERT.test(line) ? 'ASSERT' : 'CALL';
  });
  return hits;
}

// TITLE SAYS WHAT IT PROVES (Codex round-4 MEDIUM). The earlier wording — "no money
// screen retires its key before the reply is checked" — claimed repo-wide coverage
// while the implementation skips every file in KNOWN_UNFIXED_SITES. Those files are
// not verified clean; they are pinned to the exact sites the scanner already finds.
describe('F1 guard — resets are verified outside the pinned files, and the pinned files cannot drift', () => {
  const files = walk('src').map((f) => f.replace(/\\/g, '/'));

  it('requires executable recovery evidence on a reset line', () => {
    expect(classify(['idem.resetKey(); // getIdempotencyMismatchResult(error)'], 1)).toBeNull();
    expect(classify(['idem.resetKey(); /* getIdempotencyBindingRejection(error) */'], 1)).toBeNull();
    expect(classify(['idem.resetKey(); /* isDefinitiveRpcRejection(error)'], 1)).toBeNull();
    expect(classify(["const note = 'isDefinitiveRpcRejection'; idem.resetKey();"], 1)).toBeNull();
    expect(classify(['const marker = /isDefinitiveRpcRejection/; idem.resetKey();'], 1)).toBeNull();
    expect(classify(["console.debug('/*'); idem.resetKey();"], 1)).toBeNull();
    expect(classify(['console.debug(isDefinitiveRpcRejection(error)); idem.resetKey();'], 1)).toBeNull();
    expect(classify(['if (isDefinitiveRpcRejection(error)) idem.resetKey();'], 1)).toBe('recovery');
    expect(classify(['if (isDefinitiveRpcRejection(error)) { idem.resetKey(); }'], 1)).toBe('recovery');
    expect(
      classify(['if (isDefinitiveRpcRejection(unsafeIdem.resetKey())) safeIdem.resetKey();'], 1),
    ).toBeNull();
    expect(classify(['if (isDefinitiveRpcRejection(unsafeReset())) safeIdem.resetKey();'], 1)).toBeNull();
    expect(classify(['unsafe.resetKey(); if (isDefinitiveRpcRejection(error)) safe.resetKey();'], 1)).toBeNull();
    expect(classify(['if (isDefinitiveRpcRejection(error)) safe.resetKey(); unsafe.resetKey();'], 1)).toBeNull();
  });

  // CodeRabbit (PR #638, review at 0e7ee9d4b): every classify() window read RAW lines,
  // and the per-line stripper cannot see a multi-line block comment, so comment prose
  // could supply each of the three excuses. One row per excuse, plus positive controls
  // proving the mask removes only comment and string text.
  it('comment and string text above a reset cannot excuse it', () => {
    const reset = '  idem.resetKey();';
    // Recovery marker (aboveLines).
    expect(classify(['  /*', '   getIdempotencyBindingRejection(error)', '  */', reset], 4)).toBeNull();
    expect(classify(['  // if (isDefinitiveRpcRejection(error)) {', reset], 2)).toBeNull();
    expect(classify(["  const note = 'getIdempotencyBindingRejection';", reset], 2)).toBeNull();
    // A block comment opened ABOVE the 8-line window still masks the marker inside it.
    const longComment = ['/*', ...Array.from({ length: 9 }, () => ' * filler'), ' getIdempotencyBindingRejection(error)', '*/', reset];
    expect(classify(longComment, longComment.length)).toBeNull();
    // Fire-and-forget (callWindow).
    expect(classify(['  /*', '   await query.throwOnError();', '  */', reset], 4)).toBeNull();
    // Intent rotation (rotationLines).
    expect(classify(['  /*', '   <button onClick={openDialog}>', '  */', reset], 4)).toBeNull();
    expect(classify(["  const hint = 'onChange=';", reset], 2)).toBeNull();

    // Positive controls: executable evidence is still recognised, including after a
    // block comment that closes on the same line.
    expect(classify(['  if (getIdempotencyBindingRejection(error)) {', reset], 2)).toBe('recovery');
    expect(classify(['  /* why */ if (isDefinitiveRpcRejection(error)) {', reset], 2)).toBe('recovery');
    expect(classify(["  await supabase.from('t').update(row).throwOnError();", reset], 2)).toBe('throw-on-error');
    expect(classify(['  onClick={() => {', reset], 2)).toBe('intent-rotation');
  });

  // CodeRabbit (PR #638, review at 00993da04): the mask above still blanked strings one
  // line at a time and never blanked a regex literal, so a regex on the line above a
  // reset, or a template literal spanning lines, could supply an excuse. Every negative
  // row below excused its reset under that mask.
  it('regex and multi-line template text above a reset cannot excuse it', () => {
    const reset = '  idem.resetKey();';
    // A regex literal on the line above, one row per excuse.
    expect(classify(['  const marker = /getIdempotencyBindingRejection/;', reset], 2)).toBeNull();
    expect(classify(['  const call = /query.throwOnError()/;', reset], 2)).toBeNull();
    expect(classify(['  const handler = /onClick=/;', reset], 2)).toBeNull();
    // A quote inside a regex no longer opens a false string that leaves the block
    // comment after it unmasked.
    const quoteThenComment = ["  const quote = /['\"]/;", '  /*', '   getIdempotencyBindingRejection(error)', '  */', reset];
    expect(classify(quoteThenComment, 5)).toBeNull();
    // A template literal spanning lines, one row per excuse.
    expect(classify(['  const note = `', '    getIdempotencyBindingRejection(error)', '  `;', reset], 4)).toBeNull();
    expect(classify(['  const note = `', '    await query.throwOnError();', '  `;', reset], 4)).toBeNull();
    expect(classify(['  const note = `', '    <button onClick={openDialog}>', '  `;', reset], 4)).toBeNull();

    // Positive controls: the code around these literals is still read as code.
    // Division is not a regex, even with a second `/` later on the line.
    const division = '  if (total / 2 > 1 && getIdempotencyBindingRejection(error) && n / 2) {';
    expect(classify([division, reset], 2)).toBe('recovery');
    // A template's interpolation is code.
    expect(classify(['  const note = `${', '    await query.throwOnError()', '  }`;', reset], 4)).toBe('throw-on-error');
    // An apostrophe in JSX text does not mask the next line.
    expect(classify(["  <p>Don't retry</p>", '  if (getIdempotencyBindingRejection(error)) {', reset], 3)).toBe('recovery');
    // A JSX closing tag `</` is not a regex, so the handler between two of them survives.
    expect(classify(['  <b>1</b><button onClick={open}>x</button>', reset], 2)).toBe('intent-rotation');
    // A regex literal does not hide the mutating call after it on the same line.
    expect(classify(['  onClick={() => {', "    if (/^x/.test(v)) void supabase.rpc('save');", reset], 3)).toBeNull();
  });

  // CodeRabbit (PR #638, review at fb1c7cd0f): `regexCanStart()` rejected `/` after `)`, so a
  // regex written as a control statement's BODY stayed visible and could supply an excuse.
  it('a regex used as a control-statement body cannot excuse a reset', () => {
    const reset = '  idem.resetKey();';
    expect(classify(['  if (ready) /getIdempotencyBindingRejection/.test(value);', reset], 2)).toBeNull();
    expect(classify(['  while (more) /query.throwOnError()/.test(value);', reset], 2)).toBeNull();
    expect(classify(['  for (const v of values) /onClick=/.test(v);', reset], 2)).toBeNull();
    expect(classify(['  for await (const v of values) /getIdempotencyBindingRejection/.test(v);', reset], 2)).toBeNull();

    // Positive controls: only a control head's `)` opens a regex, so division after an
    // ordinary `)` still reads as code, and an executable body is still recognised.
    expect(classify(['  const rate = (a + b) / 2 + getIdempotencyBindingRejection(error) / 3;', reset], 2)).toBe('recovery');
    // A bare `await (…)` is not a control head: the `/` after it is still division.
    expect(classify(['  const rate = await (a + b) / 2 + getIdempotencyBindingRejection(error) / 3;', reset], 2)).toBe('recovery');
    expect(classify(['  if (isReady) total = count / 2 + getIdempotencyBindingRejection(error) / 3;', reset], 2)).toBe('recovery');
    expect(classify(['  if (ready) handleRecovery(getIdempotencyBindingRejection(error));', reset], 2)).toBe('recovery');
  });

  // #686: every `/` after `}` was read as division, so a regex right after a statement
  // block's `}` stayed visible and its text could supply an excuse.
  it('a regex right after a statement block cannot excuse a reset', () => {
    const reset = '  idem.resetKey();';
    expect(classify(['  if (ready) {} /getIdempotencyBindingRejection/.test(value);', reset], 2)).toBeNull();
    expect(classify(['  try { go(); } finally {} /query.throwOnError()/.test(value);', reset], 2)).toBeNull();
    expect(classify(['  else {} /onClick=/.test(v);', reset], 2)).toBeNull();
    expect(classify(['  {', '  }', '  /getIdempotencyBindingRejection/.test(value);', reset], 4)).toBeNull();
    // A function declaration's body is a statement block too (Luna, #686 round 1).
    expect(classify(['  function f() {} /getIdempotencyBindingRejection/.test(value);', reset], 2)).toBeNull();
    expect(classify(['  export async function* f(a) {} /query.throwOnError()/.test(value);', reset], 2)).toBeNull();
    expect(classify(['  export default function () {} /getIdempotencyBindingRejection/.test(value);', reset], 2)).toBeNull();
    expect(classify(['  try { go(); } catch {} /getIdempotencyBindingRejection/.test(value);', reset], 2)).toBeNull();

    // Positive controls: an object literal or a template interpolation's braces end an
    // operand, so the `/` after them is still division and the code after it stays visible.
    expect(classify(['  const r = ({a: 1}) / 2 + getIdempotencyBindingRejection(error) / 3;', reset], 2)).toBe('recovery');
    expect(classify(['  const r = x = {a: 1} / 2 + getIdempotencyBindingRejection(error) / 3;', reset], 2)).toBe('recovery');
    expect(classify(['  const r = `${ {a: 1} / 2 + getIdempotencyBindingRejection(error) / 3 }`;', reset], 2)).toBe('recovery');
    // A function EXPRESSION is an operand, so the `/` after its body is division.
    expect(classify(['  const r = function f() {} / 2 + getIdempotencyBindingRejection(error) / 3;', reset], 2)).toBe('recovery');
    expect(classify(['  const r = function () {} / 2 + getIdempotencyBindingRejection(error) / 3;', reset], 2)).toBe('recovery');
  });

  // CodeRabbit (PR #668, round 5): keyword detection read a property NAME as a keyword, so the
  // `/` after `obj.return` or after `helpers.if(a)` opened a false regex that masked the rest of
  // the line, including a mutating call that must block an intent-rotation excuse.
  it('a property named like a keyword does not open a regex', () => {
    const reset = '  idem.resetKey();';
    const handler = '  onClick={() => {';
    expect(classify([handler, "    const r = obj.return / 2 + supabase.rpc('save') / 3;", reset], 3)).toBeNull();
    expect(classify([handler, "    const r = obj?.typeof / 2 + supabase.from('t').delete() / 3;", reset], 3)).toBeNull();
    expect(classify([handler, "    if (helpers.if(a) / 2 + supabase.from('t').update(row) / 3) done();", reset], 3)).toBeNull();
    expect(classify([handler, "    const r = helpers.for(a) / 2 + supabase.rpc('save') / 3;", reset], 3)).toBeNull();

    // Positive controls: the same property-then-division lines leave executable evidence visible.
    expect(classify(['  const r = obj.return / 2 + getIdempotencyBindingRejection(error) / 3;', reset], 2)).toBe('recovery');
    expect(classify(['  const r = helpers.while(a) / 2 + getIdempotencyBindingRejection(error) / 3;', reset], 2)).toBe('recovery');
    // A real keyword and a real control head still open a regex.
    expect(classify(['  return /getIdempotencyBindingRejection/.test(value);', reset], 2)).toBeNull();
    expect(classify(['  if (ready) /getIdempotencyBindingRejection/.test(value);', reset], 2)).toBeNull();
  });

  it('division after a postfix ++ or -- cannot hide a mutation', () => {
    const reset = '  idem.resetKey();';
    const handler = '  onClick={() => {';
    expect(classify([handler, "    const r = count++ / 2 + supabase.rpc('save') / 3;", reset], 3)).toBeNull();
    expect(classify([handler, "    const r = count-- / 2 + supabase.from('t').delete() / 3;", reset], 3)).toBeNull();

    // Positive controls: executable evidence after a postfix operator stays visible, and a
    // binary `+` or `-` still lets a regex start.
    expect(classify(['  const r = count++ / 2 + getIdempotencyBindingRejection(error) / 3;', reset], 2)).toBe('recovery');
    expect(classify(['  const r = a + /getIdempotencyBindingRejection/.test(value);', reset], 2)).toBeNull();
    // `count+++ /re/` is `count++ + /re/` and `count--- /re/` is `count-- - /re/`: the
    // third operator is binary, so a regex starts and its text is not evidence.
    expect(classify(['  const r = count+++ /getIdempotencyBindingRejection/.test(value);', reset], 2)).toBeNull();
    expect(classify(['  const r = count--- /getIdempotencyBindingRejection/.test(value);', reset], 2)).toBeNull();
  });

  // CodeRabbit (PR #699): a `!` after an operand is TypeScript's postfix non-null assertion,
  // so the `/` after it is division and a mutation between two divisions stays visible.
  it('division after a TypeScript non-null assertion cannot hide a mutation', () => {
    const reset = '  idem.resetKey();';
    const handler = '  onClick={() => {';
    expect(classify([handler, "    const r = value! / 2 + supabase.rpc('save') / 3;", reset], 3)).toBeNull();
    expect(classify([handler, "    const r = rows[0]! / 2 + supabase.rpc('save') / 3;", reset], 3)).toBeNull();
    expect(classify([handler, "    const r = total()! / 2 + supabase.from('t').delete() / 3;", reset], 3)).toBeNull();
    expect(classify([handler, "    const r = obj.return! / 2 + supabase.rpc('save') / 3;", reset], 3)).toBeNull();

    // Positive controls: a prefix `!` (after an operator, a keyword or a control head) still
    // lets a regex start, so the regex text is not evidence.
    expect(classify(['  const ok = ! /getIdempotencyBindingRejection/.test(value);', reset], 2)).toBeNull();
    expect(classify(['  if (!/getIdempotencyBindingRejection/.test(value)) {', reset], 2)).toBeNull();
    expect(classify(['  return ! /getIdempotencyBindingRejection/.test(value);', reset], 2)).toBeNull();
    expect(classify(['  if (ready) ! /getIdempotencyBindingRejection/.test(value);', reset], 2)).toBeNull();
    // Executable evidence after a non-null division stays visible.
    expect(classify(['  const r = value! / 2 + getIdempotencyBindingRejection(error) / 3;', reset], 2)).toBe('recovery');
  });

  // CodeRabbit (PR #708): alias discovery read raw source, so a `resetKey: name` inside a
  // comment or string made an ordinary `name()` call count as a reset.
  it('an alias named only in a comment or string is not a reset', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reset-alias-'));
    const write = (name: string, body: string[]) => {
      const file = join(dir, name);
      writeFileSync(file, body.join('\n'));
      return file;
    };
    try {
      const callThenRefetch = ['async function go() {', "  await supabase.rpc('save');", '  refetch();', '}'];
      expect(findResetBeforeAssert(write('comment.ts', ['// const { resetKey: refetch } = useIdempotencyKey();', ...callThenRefetch]))).toEqual([]);
      expect(findResetBeforeAssert(write('string.ts', ["const doc = 'resetKey: refetch';", ...callThenRefetch]))).toEqual([]);
      // Positive control: a real destructured alias is still a reset after an unchecked call.
      expect(findResetBeforeAssert(write('real.ts', ['const { resetKey: refetch } = useIdempotencyKey();', ...callThenRefetch]))).toEqual([4]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // CodeRabbit (PR #712): the pinned-site test discovered aliases and labelled sites from RAW
  // source, the second half of residual (h). A `resetKey:` in a comment or string could invent
  // an alias there and relabel a pinned site even though the sweep itself ignored it.
  it('the pinned-site label discovers aliases from masked source only', () => {
    const commented = ['// const { resetKey: refetch } = useIdempotencyKey();', '  refetch();'].join('\n');
    // Load-bearing: the raw view DOES invent the alias, which is exactly what used to leak in.
    expect(aliasNames(commented)).toEqual(['refetch']);
    expect(aliasNames(maskNonCode(commented).split('\n').map(stripNoise).join('\n'))).toEqual([]);

    // So the site label falls back to the line text instead of a fabricated alias name.
    const line = '  refetch();';
    expect(siteIdentifiers(line, aliasNames(commented))).toEqual(['refetch']);
    expect(siteIdentifiers(line, [])).toEqual(['refetch();']);

    // Positive control: a real declaration survives masking and still names the alias.
    const real = ['const { resetKey: refetch } = useIdempotencyKey();', '  refetch();'].join('\n');
    expect(aliasNames(maskNonCode(real).split('\n').map(stripNoise).join('\n'))).toEqual(['refetch']);
  });

  // CodeRabbit (PR #697): a `/` that is itself division is an operator, so a second `/` right
  // after it opens a regex (`value / /re/.test(v)`); its text must not supply an excuse.
  it('a regex right after a division operator cannot excuse a reset', () => {
    const reset = '  idem.resetKey();';
    expect(classify(['  const r = value / /getIdempotencyBindingRejection/.test(input);', reset], 2)).toBeNull();
    expect(classify(['  const r = (a + b) / /query.throwOnError()/.test(input);', reset], 2)).toBeNull();

    // Positive controls: plain division, a closed regex followed by division, and a `//`
    // comment after division all leave the executable call visible.
    expect(classify(['  const r = a / b / 2 + getIdempotencyBindingRejection(error);', reset], 2)).toBe('recovery');
    expect(classify(['  const r = /x/g / 2 + getIdempotencyBindingRejection(error);', reset], 2)).toBe('recovery');
    expect(classify(['  const r = a / 2; // note', '  if (getIdempotencyBindingRejection(error)) {', reset], 3)).toBe('recovery');
  });

  it('scans a meaningful number of source files', () => {
    // Guards that cannot fire are worse than no guard: prove the sweep found work.
    expect(files.length).toBeGreaterThan(100);
    const withResets = files.filter((f) => /resetKey/.test(readFileSync(f, 'utf8')));
    expect(withResets.length).toBeGreaterThan(30);
  });

  it('every reset OUTSIDE the pinned files that precedes its reply check has a VERIFIED reason', () => {
    const offenders: string[] = [];
    for (const file of files) {
      if (KNOWN_UNFIXED.has(file)) continue;
      const hits = findResetBeforeAssert(file);
      if (hits.length === 0) continue;
      const lines = readFileSync(file, 'utf8').replace(/\r\n/g, '\n').split('\n');
      const allowed = ALLOWED_REASONS[file] ?? [];
      for (const lineNo of hits) {
        const reason = classify(lines, lineNo);
        // Per-SITE verification: an allowlisted file only excuses the reasons it
        // declares, and only for hits that actually exhibit one of them.
        if (reason && allowed.includes(reason)) continue;
        offenders.push(
          `${file}:${lineNo} (${reason ?? 'no reason found'}${
            reason && !allowed.includes(reason) ? ` — not declared for this file` : ''
          }) :: ${(lines[lineNo - 1] ?? '').trim().slice(0, 90)}`,
        );
      }
    }
    expect(offenders).toEqual([]);
  }, REPO_SWEEP_TIMEOUT_MS);

  it('every known-unfixed file flags EXACTLY its pinned sites', () => {
    // The point of the pin: a NEW reset-before-assert in one of these files must FAIL
    // rather than be absorbed by a whole-file exemption OR hidden by a swap that keeps
    // the count the same (Codex round-4 MEDIUM).
    const actual: Record<string, string[]> = {};
    for (const file of Object.keys(KNOWN_UNFIXED_SITES)) {
      const source = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
      const lines = source.split('\n');
      // classify() masks its own windows, so it takes the raw lines. Alias discovery and the
      // site label must not: a `resetKey:` inside a comment or string would otherwise invent an
      // alias and relabel a pinned site. Same masked view findResetBeforeAssert() scans
      // (CodeRabbit, PR #712 — the second half of residual (h)).
      const maskedLines = maskNonCode(source).split('\n').map(stripNoise);
      const names = aliasNames(maskedLines.join('\n'));
      const allowed = ALLOWED_REASONS[file] ?? [];
      // Exclude a site ONLY for a reason this file actually declares. Filtering on
      // "classify returned anything" let a new defect that merely sat near an
      // onClick=, a recovery marker or an unrelated .throwOnError() drop out of the
      // pin while the total held (Codex round-4 MEDIUM).
      actual[file] = findResetBeforeAssert(file)
        .filter((n) => {
          const reason = classify(lines, n);
          return !(reason && allowed.includes(reason));
        })
        .flatMap((n) => siteIdentifiers(maskedLines[n - 1] ?? '', names))
        .sort();
    }
    expect(actual).toEqual(KNOWN_UNFIXED_SITES);
  }, REPO_SWEEP_TIMEOUT_MS);

  it('no allowlist entry is stale', () => {
    // An allowlist that no longer matches anything is dead weight that would silently
    // excuse a future bug in that file. Every declared file must still produce hits,
    // and every declared reason must still be exhibited by at least one of them.
    for (const [file, reasons] of Object.entries(ALLOWED_REASONS)) {
      const hits = findResetBeforeAssert(file);
      expect(hits.length, `${file} is allowlisted but has no reset-before-assert sites`).toBeGreaterThan(0);
      const lines = readFileSync(file, 'utf8').replace(/\r\n/g, '\n').split('\n');
      const seen = new Set(hits.map((n) => classify(lines, n)));
      for (const reason of reasons) {
        expect(seen.has(reason), `${file} declares '${reason}' but no site exhibits it`).toBe(true);
      }
    }
  }, REPO_SWEEP_TIMEOUT_MS);

  it('the split-invoice action retains its key until the verified reply', () => {
    const src = readFileSync('src/pages/OrderDetail.tsx', 'utf8').replace(/\r\n/g, '\n');
    const start = src.indexOf('const handleCreateInvoice');
    expect(start, 'handleCreateInvoice handler not found — did it get renamed?').toBeGreaterThan(-1);
    const rest = src.slice(start);
    const end = rest.indexOf('\n  };');
    expect(end, 'could not find the end of handleCreateInvoice').toBeGreaterThan(-1);
    const handler = rest.slice(0, end);
    const call = handler.indexOf("supabase.rpc('create_split_invoices_from_order'");
    const verified = handler.indexOf("assertRpcResult<string[]>(data, 'create_split_invoices_from_order')");
    const reset = handler.indexOf('splitInvoiceIdem.resetKey()');
    expect(call).toBeGreaterThan(-1);
    expect(verified).toBeGreaterThan(call);
    expect(reset).toBeGreaterThan(verified);
    expect(src).not.toContain("supabase.rpc('create_invoice_from_order'");
    expect(src).not.toContain('const createInvoiceIdem');
  });

  /**
   * Found by driving the real screen, not by the sweep: reordering the post-RPC reset
   * is not enough when a BUTTON retires the key before the RPC runs. Both RPCs below
   * take a payload that cannot vary between attempts — cancel_order_with_notice takes only
   * (p_order_id, p_performed_by, p_idempotency_key) and create_split_invoices_from_order only
   * (p_order_id, p_salesman_id, p_invoice_type, p_idempotency_key) — so reopening
   * either dialog is the SAME intent and must reuse the key.
   *
   * Deliberately NOT asserted here: voidOrderIdem (void_order takes a free-text
   * p_reason) and updateOrderIdem (update_order_items takes p_items). Those resets
   * encode real intent rotation; the correct fix is a scoped key, tracked separately.
   */
  /**
   * Every reset of a fixed-payload key must sit directly after that RPC's verified
   * reply — which is a positive property, not the absence of an `onClick` on the same
   * line. STRENGTHENED 2026-09-03 (Codex MEDIUM, F1): matching `onClick` lexically on
   * the reset's own line let a multiline handler, or an onClick calling a helper that
   * resets, pass. Requiring a matching assert above each reset rejects all three, and
   * requiring at least one reset per key means deleting the call cannot pass either.
   */
  const FIXED_PAYLOAD_KEYS: Array<[string, string]> = [
    ['cancelOrderIdem', 'cancel_order_with_notice'],
    ['splitInvoiceIdem', 'create_split_invoices_from_order'],
  ];

  // CLAIM LIMITED to what this actually proves (Codex round-3 MEDIUM): it checks that
  // the RPC name and an assertRpcResult BOTH appear in the 25 lines above each reset.
  // Those tokens could belong to separate calls or branches, so this is a LEXICAL
  // proximity check, not proof that the reset directly follows its own verified call.
  // It is still worth keeping — it catches a reset moved away from its call entirely,
  // and it fails closed when the key is renamed or deleted.
  it('every fixed-payload key has its RPC name and an assert in the lines above it', () => {
    const lines = readFileSync('src/pages/OrderDetail.tsx', 'utf8').replace(/\r\n/g, '\n').split('\n');
    for (const [idem, rpc] of FIXED_PAYLOAD_KEYS) {
      const resets = lines
        .map((l, i) => [l, i] as const)
        .filter(([l]) => l.includes(`${idem}.resetKey()`));
      expect(resets.length, `${idem}.resetKey() not found — renamed or deleted?`).toBeGreaterThan(0);
      for (const [line, i] of resets) {
        const above = lines.slice(Math.max(0, i - 25), i).join('\n');
        expect(
          above.includes(`'${rpc}'`) && /assertRpcResult/.test(above),
          `${idem}.resetKey() at line ${i + 1} is not preceded by a verified ${rpc} reply: ${line.trim()}`,
        ).toBe(true);
      }
    }
  });

  /**
   * Every key whose post-RPC reset this change moved, on a page that can navigate to a
   * DIFFERENT record of the same type while staying mounted, must be record-scoped.
   *
   * Retaining the key across an ambiguous reply is the point of F1 — but on a detail
   * page that does not remount when the route id changes (most `<x>/:id` routes in
   * src/appPages.tsx are rendered without a `key` prop; `jobs/:id` and, since
   * 2026-10-23, `deliveries/:id` are keyed by id via JobDetailRoute and
   * DeliveryDetailRoute), an unscoped retained key can replay record A's receipt
   * against record B.
   *
   * The keyed routes do not weaken the rationale for any key listed below. None of the
   * record-scoped keys lives on JobDetail. DeliveryDetail's followupIdem keeps its route
   * scope as a second guard, and the other pages they live on -- OrderDetail,
   * InvoiceDetail, FieldApplicationInvoice, Returns, PrepaymentManagerPanel,
   * MonthEndClose -- are still rendered unkeyed, so the record scope stays load-bearing.
   *
   * SCOPE OF THIS PR, narrowed 2026-09-03 after the round-2 Codex review found the
   * generalisation unsafe, and narrowed AGAIN after round 4. A key is only listed here
   * when the route id is the WHOLE of what a retry can vary — not merely the record
   * the RPC names. Round 4's HIGH: complete_delivery also sends the signature,
   * per-item quantities and issue notes, so a route-scoped retained key would replay
   * the FIRST payload while the screen reported the edited one. Route scope binds the
   * record; it does not bind the payload.
   *   - DeliveryDetail — create_followup_delivery ONLY. Its payload is exactly
   *     (p_original_delivery_id, p_performed_by, p_idempotency_key). cancel, void and
   *     complete send mutable free-text or quantity fields and stay in main's order.
   *   - InvoiceDetail — transfer_invoice_to_job sends the route id. saveIdem is absent
   *     because it is already record-scoped via its second argument.
   *   - FieldApplicationInvoice — delete_invoices sends [id] and
   *     transfer_invoice_to_job sends id, both the route id.
   *
   * Deliberately NOT here, because route-id scoping would NOT match what the RPC
   * targets and would give false assurance — these pages were reverted to main and are
   * tracked as follow-up: QuoteBuilder (RPCs target component state `quoteId`, and
   * `/quotes/new` has no id at all), BlendTicketDetail (RPCs target asynchronously
   * hydrated `ticket.id`), and every page whose intent lives in an in-page payload
   * rather than the route — PrepayWorkspacePanel, Deliveries batch cancel, Invoices
   * batch void/delete, PaymentAllocation, FinanceChargePreviewModal, Quotes,
   * DeliveryRemainders, NewOrder, QuickDeliveryModal, FieldSetup. Binding those needs
   * the request payload, not the URL — see docs/manual/KNOWN_ISSUES.md.
   */
  const RECORD_SCOPED_KEYS: Record<string, string[]> = {
    'src/pages/DeliveryDetail.tsx': ['followupIdem'],
    'src/pages/InvoiceDetail.tsx': ['transferToSchedulingIdem'],
    'src/pages/FieldApplicationInvoice.tsx': ['deleteIdem', 'transferToSchedulingIdem'],
  };

  // CLAIM LIMITED (Codex round-3 MEDIUM): this asserts the DECLARATION contains
  // `id ?? ''`. It does NOT verify that the RPC sends that same id, that the handler
  // uses this hook, or that no other mutable selector can become the target — those
  // are properties of the call site, checked by reading it, not by this test. The list
  // is also manually enumerated, so it cannot discover a page or key nobody added.
  // What it does buy: a scoped key silently losing its scope fails immediately.
  it('the enumerated record-scoped keys still declare a route-id scope', () => {
    for (const [file, keys] of Object.entries(RECORD_SCOPED_KEYS)) {
      const src = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
      for (const key of keys) {
        const decl = src.match(new RegExp(`const ${key} = useIdempotencyKey\\([\\s\\S]{0,200}?\\);`));
        expect(decl, `${file}: ${key} declaration not found — renamed or removed?`).not.toBeNull();
        expect(
          /id\s*\?\?\s*''/.test(decl![0]),
          `${file}: ${key} retains its key across an ambiguous reply but is NOT scoped by the route id — record A's receipt could replay against record B. Declaration: ${decl![0].replace(/\s+/g, ' ')}`,
        ).toBe(true);
      }
    }
  });

  it('the order-scoped keys are bound to the route id, not just operation+user', () => {
    // Codex HIGH (F1): OrderDetail does NOT remount when the route id changes, so an
    // unscoped key could replay order A's receipt against order B once the per-click
    // reset was removed. The third argument is the hook's intentScope.
    const src = readFileSync('src/pages/OrderDetail.tsx', 'utf8').replace(/\r\n/g, '\n');
    for (const [idem] of FIXED_PAYLOAD_KEYS) {
      const decl = src.match(new RegExp(`const ${idem} = useIdempotencyKey\\([^)]*\\)`));
      expect(decl, `${idem} declaration not found`).not.toBeNull();
      expect(
        /id\s*\?\?\s*''/.test(decl![0]),
        `${idem} must be scoped by the route id: ${decl![0]}`,
      ).toBe(true);
    }
  });

  // Consolidate drafts was retired 2026-11-11 (each delivery bills on its own invoice; lines can't move
  // between invoices), together with the stale-order guard this block used to pin. Nothing on the page may
  // call it again without bringing that guard back.
  it('the order page no longer calls consolidate_draft_invoices', () => {
    const src = stripCommentsAndStrings(readFileSync('src/pages/OrderDetail.tsx', 'utf8').replace(/\r\n/g, '\n'));
    expect(src).not.toMatch(/handleConsolidateDrafts|consolidateIdem/);
    expect(readFileSync('src/pages/OrderDetail.tsx', 'utf8')).not.toContain("'consolidate_draft_invoices'");
  });
});

/**
 * F1, ALIASED-RESET CLASS — the sites that name the hook's method through a
 * destructured rename (`const { resetKey: resetSaveQuoteIdempotencyKey } = ...`).
 * The original F1 sweep matched the literal spelling `resetKey()` and therefore could
 * not see any of them; both defects below were live on main after #584 shipped.
 *
 * Each test pins the PAIR rather than one half of it. That distinction is the whole
 * point here: "an assertRpcResult appears near this reset" is satisfied BY THE BUG,
 * because the buggy order still has the assert — one line below instead of above. The
 * property that separates fixed from broken is ORDER, so order is what is asserted.
 *
 * CLAIM LIMITED: these are lexical source checks over a located region. They do not
 * execute the handlers, so they cannot prove branch reachability or React state
 * timing. What they buy is that reverting either reset to its old position, deleting
 * the emptiness test that replaces an assert in the early-return branch, or renaming a
 * key out from under the pin, fails immediately rather than silently.
 */
describe('F1 aliased-reset class — the renamed resets verify before they retire', () => {
  const ALIASED_SAVE_SITES = [
    { file: 'src/pages/QuoteBuilder.tsx', rpc: 'save_quote', reset: 'resetSaveQuoteIdempotencyKey' },
    { file: 'src/pages/CustomerDetail.tsx', rpc: 'save_customer', reset: 'resetSaveCustomerIdempotencyKey' },
  ];

  it.each(ALIASED_SAVE_SITES)('$rpc verifies its reply before retiring $reset', ({ file, rpc, reset }) => {
    // Comments are blanked first (strings are NOT — the search keys off the RPC name),
    // so none of the three offsets below can be satisfied by prose. Without this, the
    // long F1 comment that sits between the call and the assert — and which names both
    // `assertRpcResult` and the reset — was itself scannable source (gpt-5.6-sol).
    const lines = stripCommentsOnly(readFileSync(file, 'utf8').replace(/\r\n/g, '\n')).split('\n');

    // FAIL CLOSED: every offset must exist, so renaming or deleting any of the three
    // participants breaks the test instead of vacuously passing it.
    const callIdx = lines.findIndex((l) => l.includes(`.rpc('${rpc}'`));
    expect(callIdx, `${rpc} call not found in ${file} — renamed?`).toBeGreaterThan(-1);
    const assertIdx = lines.findIndex(
      (l, i) => i > callIdx && l.includes('assertRpcResult') && l.includes(`'${rpc}'`),
    );
    expect(assertIdx, `no assertRpcResult for ${rpc} after its call`).toBeGreaterThan(-1);
    const resetIdx = lines.findIndex((l, i) => i > assertIdx && l.includes(`${reset}()`));
    expect(resetIdx, `${reset}() does not follow the verified ${rpc} reply`).toBeGreaterThan(-1);

    // THE DEFECT ITSELF: a reset between the call and the assert that verifies it.
    //
    // The one exception is a reset that carries its own receipt test on the same
    // line — CustomerDetail's route-changed branch must return quietly rather than
    // throw into a record that is no longer on screen, so it tests the reply inline
    // instead. That exception is not a hole: the test below pins the inline check, so
    // deleting it fails there rather than being excused here.
    //
    // `hasReceiptId(data, ...)` is the current form and is STRICTLY stronger than the
    // `data != null` this once accepted: assertRpcResult rejects only a MISSING reply,
    // so `{}` passed the old test while carrying no id at all (CodeRabbit, #603).
    const offending = lines
      .slice(callIdx, assertIdx)
      .filter((l) => l.includes(`${reset}()`) && !/hasReceiptId\(\s*data\s*,/.test(l));
    expect(
      offending,
      `${reset}() retires the key before the ${rpc} reply is verified — an empty reply ` +
        'with no error is ambiguous, so the retry would travel under a fresh key the ' +
        'server cannot replay and the record would be written twice',
    ).toEqual([]);
  });

  it('CustomerDetail releases the key on a route change only for a NON-EMPTY reply', () => {
    const lines = stripCommentsOnly(
      readFileSync('src/pages/CustomerDetail.tsx', 'utf8').replace(/\r\n/g, '\n'),
    ).split('\n');
    const resets = lines.filter((l) => l.includes('resetSaveCustomerIdempotencyKey()'));
    expect(resets.length, 'resetSaveCustomerIdempotencyKey() not found — renamed or deleted?').toBeGreaterThan(0);

    const conditional = resets.filter((l) => /\bif\s*\(/.test(l));
    expect(
      conditional.length,
      'the route-changed conditional release disappeared — this pin exists to bind it',
    ).toBe(1);
    expect(
      conditional[0],
      'the route-changed branch must prove the reply is a RECEIPT before releasing the key. ' +
        'Neither `!error` nor `data != null` does: save_customer can answer `{}` with no ' +
        'error, which passes assertRpcResult untouched while naming no customer at all.',
    ).toMatch(/!error\s*&&\s*hasReceiptId\(\s*data\s*,\s*'customer_id'\s*\)/);
  });
});

/**
 * A number the operator cannot see is a job they cannot save.
 *
 * `next_job_number` was called as `if (!error && data) setJobNumber(...)`, which threw
 * away BOTH failure shapes — a raised error and an empty reply — and left the field
 * blank with no explanation. Since the F2 number-generator gate applied live
 * (2026-09-04) a deactivated or out-of-role profile takes exactly that path.
 */
describe('JobDetail — a failed job-number lookup is explained, not swallowed', () => {
  it('reports the failure to the user and to Sentry, and names the role gate', () => {
    // Comments blanked (strings kept): the region below is preceded by a long comment
    // that names `toast`, `Sentry.captureException` and `INSUFFICIENT_ROLE`, every one
    // of which would otherwise satisfy this pin on its own.
    const src = stripCommentsOnly(readFileSync('src/pages/JobDetail.tsx', 'utf8').replace(/\r\n/g, '\n'));
    const callAt = src.indexOf(".rpc('next_job_number')");
    expect(callAt, 'next_job_number call not found — renamed or removed?').toBeGreaterThan(-1);
    const region = src.slice(callAt, callAt + 1400);

    expect(
      region,
      'next_job_number binds its error and then discards it — the operator sees a blank field',
    ).not.toMatch(/if\s*\(\s*!\s*error\s*&&\s*data\s*\)/);
    expect(region, 'a next_job_number failure must reach the user').toMatch(/toast\(/);
    expect(region, 'a next_job_number failure must be recorded').toMatch(/Sentry\.captureException/);
    expect(
      region,
      "the role gate must be named for the user — 'INSUFFICIENT_ROLE' is not an error message",
    ).toMatch(/INSUFFICIENT_ROLE/);
  });
});
