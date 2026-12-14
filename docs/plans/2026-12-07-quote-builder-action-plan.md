# Quote Builder Action Plan (v2, nothing built yet)
> **Superseded for order and scope by [the master list](2026-12-07-quote-page-master-list.md).** Keep this file for per-item detail and Astra's conditions only.

Source: Claude Duet "Quote Builder Audit – Dec 7, 2026". Mason picked Tier 1, 2, 3 and "time speed first" (2026-12-07).
v2 adds an Astra plan review (28 findings, `VERDICT: NEEDS-WORK`) and a live test of each bug on a private local copy of the app (invented data, headless, nothing live touched).
Status: **PLAN ONLY. No code until Mason says go.**

## What the live test showed (staging code 56f77d57a, 2026-12-07)

| Bug | Result in the running app |
|---|---|
| B1 wrong rep on PDF | **Confirmed.** The PDF printed the signed-in user's profile. The screen has no sales-rep control at all. (The two-user swap could not be set up locally; the code confirms it.) |
| B2 wrong help text | **Confirmed.** Getting Started says to click "Apply Program"; the quote builder has no such button. |
| B3 Remove section | **Confirmed.** A section and its lines vanish with no question. Removing one line does ask. |
| B4 Template / Rollover | **Confirmed.** Both are offered with unsaved edits and no warning; the template saved the old rate (2), not the on-screen one (5). |
| B6 unit cleared | **Confirmed.** 25 gal ($625.00) dropped to 1.56 gal ($39.00) on screen. Save then refused it. |
| B7 change product | **Confirmed.** A typed rate of 5 was replaced by the new product's default of 32 oz. |
| E8 typed quantity | **Confirmed.** A hand-typed quantity of 77 became 0 when a rate was typed, with no message. |
| Speed | **Some lag.** 42 lines: about 0.2 s per keystroke on average, up to 0.6-0.7 s worst case, on a desktop. A tablet will be slower. |

B6 and E8 are in Taha's price-math lane until Dec 15, so they stay listed for him.

## Decisions (Mason, 2026-12-07)

1. **Rep on the quote:** defaults to whoever started the quote, and can be changed. Office and admin users can pick any rep now. Reps naming another rep needs a database change, which comes after Dec 15 with Taha.
2. **Section-name pick list:** Burndown, Pre-emerge corn, Post-emerge corn, Pre-emerge soybean, Post-emerge soybean, Fungicide corn, Fungicide soybean, Side dress, Seed treatment, plus "type your own".
3. **A copied section starts as Just quoting.**

## Rules we work inside
- Quoting-screen changes wait for Taha's rollover fix (planned Tue Dec 8); check it actually landed first.
- Taha owns price math, holds, booking stock, **quote sending** and billing until Dec 15. B1 touches the emailed PDF and B4 touches rollover, so **ask Taha** before PR A (not just a heads-up).
- Every change to a file with "quote" in its name gets Luna reviews plus one Sol review before merge.
- Each PR is tested on the private local copy with before-and-after checks. Saved prices, margins, stock holds and invoices must not change except where a line below says so. The checks include reopen-after-save, a failed save and a retry.

## Step 0: today (not on the quoting screen)
| Item | Change |
|---|---|
| B2 | Getting Started and Crop Programs: say plainly that programs load from the **Job** screen. Fix the next help step's wrong claim that "Planned" reserves stock (wording checked with Taha). Reword again when F1 ships. |

The speed check is done (above). Typing lag is real but moderate, so P1 (faster typing) moves into the "Later" list, after the fixes.

## PR A: safety fixes (after Taha's fix and his OK)
| Item | Change, with Astra's conditions |
|---|---|
| B1 | "Sales rep" box: filled with the starter on **new** quotes only. Existing quotes show their saved rep, falling back to the original creator, and are never silently reassigned. Admins and office can change it. It is saved through the normal quote save (not a separate update) and counts as an unsaved change. Preview, download **and** the emailed PDF all print it. Rollover keeps the original rep. |
| B3 | "Remove section 'Pre-emerge corn' and its 6 lines?" confirm. |
| B4 | Roll over and Save as template are blocked while there are unsaved or saving changes: "Save first." The check happens when the action runs, not only when the menu opens. |
| B7 | **Superseded by Mason 2026-12-08 (master list PR 8):** changing the product always takes the new product's default rate and shows a "rate changed from X to Y" note. A rate and its unit always move together. |

## PR B: small polish
| Item | Change |
|---|---|
| E3 | Section-name pick list (Decision 2); custom and old names stay editable. |
| E9 | Hide "Reset note" after a rep deliberately blanks a note; keep a way to restore it. |
| P2 | Product picker draws the first 50 matches with a "Show more" button, so nothing becomes unreachable. |
| B5 | Box to edit or remove the section's printed note. Names exactly which note it is; tested on preview, download and email. |
| ~~E7~~ | **Dropped.** The code says the table cuts off numbers at 1024 px; the audit had this backwards. |

## PR C1: multi-program time savers
| Item | Change, with Astra's conditions |
|---|---|
| E2 | **Duplicate section** (Just quoting, new identities, no copied price approvals or saved IDs). Move section up and down. The section menu shows on a one-section quote too, but Remove stays hidden on the last section. **Moving or copying single lines between sections is dropped for now**: a line moved into a Firm section would hold stock. |
| E1 | "Acres for this section" fills only lines with **no** acres. It never overwrites typed acres or typed quantities, and never marks acres as "from field". |
| F2 | Section $/acre on screen only when every line shares the same acres; otherwise it shows "mixed acres". It is the grower's selling price, never cost. |
| E4 | Save lists all plain form problems at once and jumps to the first. Confirmations (acres check, price-increase consent) keep their current order. |

## PR C2: Add a crop program to a quote (its own PR)
F1 adds a saved program to a quote at today's prices. It does **not** reuse the Jobs price conversion, which would double-convert units (16× to 128× off). Each line goes through the normal quote product path. Every program row is checked (product active, price present, unit supported), and skipped rows are named. Proof: an imported line and the same line entered by hand must give identical quantity, price, total and margin.

## Later
- P1 faster typing on big quotes (measured lag above). P3 faster quote opening needs its own timing first.
- F2 on the PDF, F7 per-acre PDF layout.
- F4 copy a pass to several fields (needs a per-field acres rule).
- E5 smarter product picker and E6 compact section header: not picked yet; Mason to decide later.
- With Taha after Dec 15: B6, E8, F3, F5, F6, F9, and reps naming another rep on a quote (database change).
- F8 templates on existing quotes: needs a database plan first.

## Risks
- QuoteBuilder is one ~7,000-line file. PRs go one after another, not in parallel.
- B7 decides when a line's rate resets and E1 decides which numbers a line keeps, so they get before-and-after money checks.
- Astra's full report and the test results are kept as evidence; they are not proof that the future PRs are right.
