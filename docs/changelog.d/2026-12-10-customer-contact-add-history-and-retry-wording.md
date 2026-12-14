## 2026-12-10 — Customer contact Add: history entry and retry wording

- An Add now writes its `contact_added` activity entry as soon as the contact row exists, before the make-primary step. A failed promotion followed by Cancel no longer leaves a saved contact with no history.
- When retry recovery finds the saved contact has different details and opens it for editing, the `contact_added` entry is logged then (using the saved details), so a later Save no longer leaves `contact_updated` as the only history.
- An edit saved after a failed promotion now logs `contact_updated` right away, so the history matches the saved row even if the rep cancels.
- The retry message after a lost Add reply now says the contact is already saved as a regular contact and making them primary has not gone through yet.
- Proof: `CustomerContacts.test.tsx` (41 tests), `tsc --noEmit` and eslint pass; new test covers failed promotion then Cancel. Not run: live app walkthrough.
- Known-issues file `2026-12-04-customer-contact-add-retry-followups.md` reduced to the one item left: recovery after Cancel, reload or remount is by design (the rep checks the contact list first); it needs a stored retry id and is not built.
