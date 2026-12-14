// Written by the release bot (.github/scripts/release-flow.mjs) for each release. Don't edit by hand.
export interface ReleaseNotes {
  version: string;
  date: string;
  items: string[];
}

export const releaseNotes: ReleaseNotes = {
  "version": "0.4.0",
  "date": "2026-12-14",
  "items": [
    "Crop program previews show the price per acre, warn when prices change, and explain when switching customers clears acres.",
    "Statements (PDF and email): a new \"Available prepayment\" line, and the amount due after it, in the header, totals and payment stub.",
    "AR Aging: a \"Send again\" / \"Retry the same send\" button next to Email statements; reminders paused when the As of Date is not today; plain-word messages when a prepayment balance is out of step.",
    "Admins verify ambiguous supplier prices before saving a bulk import.",
    "If New Order loses its connection while creating an order, it now offers \"Finish previous order\" instead of letting you create the same sale twice.",
    "None from this PR alone (the screens PR shows the prepayment line on statements).",
    "On a booked quote, Remove section is greyed out, with the product and amount named, when that product was already drawn and no other section covers it.",
    "Nothing in the app. Only local test tooling changes.",
    "Example from the local browser test (Burndown, 7 acres each line):",
    "Section line: `Section total: $145.52 · $20.79 per acre`",
    "Totals box: `Burndown ($20.79/acre)   $145.52`",
    "A mixed-acre pass (100 and 80 acres) shows only `Section total: $2,063.14`.",
    "Line prices, quote totals, saved quotes, holds and stock are unchanged.",
    "A confirm before a whole section disappears.",
    "Greyed-out Remove, Save as template or Roll over, each with its reason.",
    "After a removal, keyboard focus moves to the neighbouring section.",
    "a quote from a template, or a rollover of a finished booking, now works when a seasonal product is turned off, leaving it out with a note. Rolling over an open booking with a turned-off product that still has quantity left says which product to turn back on first and how much is left at which level.",
    "Invoices now print in the Chem Man layout, with an activity log, a \"Total due\", a tear-off payment stub and an option to print one page per payer on a split sale.",
    "On a new quote, picking a template opens the new draft once. A rep who already typed lines or notes is asked first.",
    "Office staff can complete a job when optional weather or gallons are blank.",
    "Admins can correct an EPA product's ingredients from its own label (form, strength incl. lb/gal, a.i. or acid equivalent), with the label link and a reason; later EPA lookups show the difference instead of overwriting it.",
    "after you send a rolled-over booking, CRX offers to close the rest of last season's booking so its stock is released, and reminds you until you do."
  ]
};
