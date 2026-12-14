# Quote Page Upgrades: Master List v3 (2026-12-07, nothing new built yet)

**This file is the one authority for what we build and in what order.** [The action plan v2](2026-12-07-quote-builder-action-plan.md) only holds per-item details and Astra's conditions; where they differ, this file wins.

Reviews so far:
- Astra plan review: 28 findings, folded in.
- Live headless test: B1-B4, B6, B7 and E8 confirmed.
- **Sol 6.2 high plan review: 52 findings, `NEEDS-WORK`.** The structural fixes are applied below. Its per-item conditions go into each PR's build checklist; the full report is kept as evidence.

Sources: the Quote Builder audit, the "Quoting page edits and disclaimers" session, the #3288 session, the "Quote versioning" session and the open GitHub quote issues.

## Already done
- **#3284** stronger PDF disclaimer. **In staging, not production yet**; it ships with the next release.

## Rules for every PR
- Start only after Taha's rollover fix is **confirmed merged in staging**. Record the exact commit each PR starts from.
- Taha owns price math, holds, bookings, quote sending, rollover and billing through 12-15. **Every PR that touches those names Taha's Approve as its gate, or waits until after 12-15.**
- Every PR that changes any file with "quote" in its name gets Luna reviews until clean, then **one Sol review of the final commit**. A rebase or later edit means a fresh Sol.
- PRs touching the same file go one after another, never side by side.
- Proof per PR, on the private test copy, with named before-and-after checks. Cover new and existing quotes, a sent Firm booking, a job-linked section, a failed save and a lost-reply retry, and confirm saved prices, holds and invoices are unchanged.
- Money stays exact: any new $ figure (such as $/acre) is computed from the saved total and only rounded for display.

## Build order

### Step 0 (today, not on the quote screen)
B2: fix the help text that names a non-existent "Apply Program" button. Use exact stock wording: only **Firm on a sent quote** holds stock; Maybe counts in purchasing plans; Just quoting holds nothing.

### Before anything new: check with Taha (no code)
- **KI-193 (#2182):** a duplicated or template quote can be emailed at old prices. The 14-day offer would add a fresh "good for 14 days" promise to those old prices, so this must be fixed (or ruled out) **before** the 14-day offer ships.
- **B6:** check whether the "$39.00 instead of $625.00" amount can reach a preview or download PDF today. If it can, it's an urgent fix for Taha now.

### PR 1: stop reps losing work
| Item | What it does |
|---|---|
| B3 | "Remove section 'Pre-emerge corn' and its 6 lines?" confirm. A booked or job-linked section says what removing it would affect. |
| B4 | Roll over and Save as template are blocked while unsaved or mid-save. The check runs when the action runs. |
Gate: Taha's Approve for the rollover part.

### PR 2: add a crop program to a quote (F1), moved up by Mason 12-07
- A **preview screen first**: shows each pass, its products, rates, units and today's price for this customer, and flags any missing product or price.
- The rep confirms; the program lands as **Just quoting** sections, never Firm.
- Proof: each imported line matches the same line typed by hand (quantity, price, total) for liquid, dry and seed products.
- The help text is updated in the same PR.
- No Taha gate (current tier price, no new price math), so it does not wait on him.

### PR 3: right sales rep on the quote
B1: a "Sales rep" box, saved **inside the normal quote save** (proven with save, reopen and retry). It counts as an unsaved change. New quotes default to the starter; existing quotes keep their rep; rollover keeps the original rep. The rule for template and duplicate quotes is written into the PR. Preview, download and email all print it.

### PR 4: the 14-day offer (#3288)
- "Offer good until" = send date + 14 calendar days in Central time, the same date on screen and PDF.
- The rep sees a flag only after that date (Mason: flag only). A deliberate re-send restarts the 14 days (Mason); a retry after an email failure does **not**.
- "Booked prices hold through <the quote's actual stored hold date>", printed only where a price is actually booked.
- The emailed PDF is built from the saved quote, not from whatever is on screen.
- Quotes sent before this change get a defined display.
Waits for KI-193 to be fixed or cleared with Taha. Gate: Taha's Approve.

### PR 4b: "What changed since last sent" (Mason yes, 12-07)
On a re-send, show the rep every line whose selling price changed since the last sent version, plus the total difference, before it goes out. It uses the existing version history (V1, V2). Informational only; the expired-offer flag stays a flag. Right after PR 4, because it uses the same send path. Gate: Taha's Approve (quote sending is his to 12-15).

### PR 5: one shared Save-check (E4)
Save lists every plain form problem at once and jumps to the first, opening collapsed sections. Confirmations (acres check, price-increase consent) keep their order. **This comes before auto-save**, so both use the same rules.

### PR 6: auto-save (#3285)
- Only on **already-saved drafts**; it never creates the first copy of a quote.
- It never runs during Send, Book or Schedule, and an edit typed during an auto-save stays unsaved.
- If the draft has problems it pauses quietly ("Not saved: fix 2 items") with no pop-ups.
- It never touches holds, orders, send dates or versions.

### PR 7: building passes fast
| Item | What it does |
|---|---|
| E3 | Section-name pick list (Mason's list) plus "type your own". |
| E2 | **Duplicate section:** a clean copy at Just quoting, with no booking, job or approval carried over, and priced at today's prices (the rep sees any change). Move sections up and down without changing anything else. |
| E1 | "Acres for this section" fills only blank lines and never touches typed acres or typed quantities. |
| F2 | $/acre for each pass **for staff while building**: the pass total divided by the pass's acres, shown only when the lines share acres ("mixed acres" otherwise). |

### PR 8: B7, show the rate change when a product is switched
**Mason 2026-12-08: switching a product loads the new product's suggested rate, never the old typed rate** (different products need different rates; a carried-over rate could over-apply). The app already does this when the new product has a default rate. PR 8 does two things: (1) when the new product has **no** default rate, the rate is left blank for the rep to fill in instead of carrying the old one over (today `assignProduct` in `QuoteBuilder.tsx` falls back to the old `actual_rate`); (2) a visible note on the line ("Rate changed from 32 oz to 1 pt", or "Enter a rate for this product") so the rep notices. The rate that fills the line is the product's default rate (`products.rate_per_acre`); `suggested_rate` stays as the "Suggested …" hint text under the line and is not copied into the rate. Proof covers both cases. Taha was told it goes to him for Approve.

### PR 9: small polish
- E9: hide "Reset note" after a deliberate blank.
- B5: edit or remove the section's printed note (exactly one named field; checked on preview, download and email).
- P2: product picker with "Show more".
- E5 step 1: category filters (herbicide, fungicide, adjuvant, fertilizer, seed).

### PR 10: per-acre PDF (F2-PDF, F7)
One per-acre preset using the existing PDF columns, with the same pass $/acre as the screen. Totals and the disclaimer stay. Used by preview, download and email.

### PR 11: faster typing (P1)
Time it on a real tablet first. Fix whatever is actually slow, then re-time. (Desktop test: about 0.2 s median, about 0.6 s worst, on 42 lines.)

### Later
- E5 step 2: "used before for this grower" ordering and "Enter adds the top result" (after customer-scoping and wrong-package risks are solved).
- Parked: the copy-line-back button, faster quote opening (P3), copying a pass to several fields (F4), compact header (E6), templates on existing quotes (F8), #3205 callbacks, #1718 product notes.

### Taha's after 12-15
B6 (unit cleared), E8 (typed quantity lost), KI-193 (if not done earlier), #2770, F3 containers, F5 options, F6 better email, F9 price tools, reps naming another rep (database change), and the database checks #1970, #2261, #1966, #2075.

## Mason's decisions (2026-12-07)
- Rep: defaults to the starter; admins and office can change it now; reps later with Taha.
- Section names: the audit's list plus "type your own".
- A copied section starts as Just quoting.
- 14-day offer: flag only; a re-send restarts it.
- Wanted: staff per-acre on the builder, faster typing, a smarter picker, per-acre PDF.

- Add the "what changed since last sent" summary on re-send (PR 4b): **yes**.
- Move "Add a crop program" up to PR 2: **yes**.
