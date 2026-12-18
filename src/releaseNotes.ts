// Written by the release bot (.github/scripts/release-flow.mjs) for each release. Don't edit by hand.
export interface ReleaseNotes {
  version: string;
  date: string;
  items: string[];
}

export const releaseNotes: ReleaseNotes = {
  "version": "0.5.0",
  "date": "2026-12-19",
  "items": [
    "While a job is starting, its form is briefly locked so nothing you type can be lost.",
    "Section menus explain disabled actions, PO import supports keyboard removal, and reports distinguish planned acres and show zero without a minus sign.",
    "Nothing in the app. Only agents see the clearer guard message.",
    "My Day locks fields during submission, and a late receipt no longer closes a newer receiving form.",
    "Cancelling Add User clears the draft before the next person is entered.",
    "The PDF button shows progress and ignores extra clicks while preparing the file. You can try again after a failed download.",
    "A warning dialog when the same check (same customer, same number, same amount) is entered a second time in any of the three screens, with Record Anyway for a genuinely different check.",
    "None from this PR alone, except that a genuine duplicate is refused with a plain message until the screens PR (Record Anyway dialog) lands, which is why both ship in the same release.",
    "Staff can check a pending EPA lookup or retry a document save without losing their next draft.",
    "Sales Reports shows exact cents, flags incomplete totals, and prints the date cutoff even when only an end date is selected.",
    "A late reply can no longer close the next Dispatch wizard. The crew member box keeps the next name typed during a save. Field review identifies which passes match and tells the office when a comparison is incomplete.",
    "While saving, editing and closing are unavailable. A supplier reference appears under imported order numbers. On returning to the list in the same tab, check all unconfirmed documents against the originals. Show all orders dismisses that view."
  ]
};
