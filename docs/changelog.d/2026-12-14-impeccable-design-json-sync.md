## 2026-12-14 - Impeccable design summary matches today's design rules

`.impeccable/design.json` is the design summary the Impeccable plugin reads when it audits screens. Its last update was
2026-11-02, before Style D, Taha's UI rulebook, "Looks generated: avoid" (#3808), the new-page starters (#3877), the shared
pieces list (#3883) and the code-health block on emoji icons and gradients (#3885).

- The narrative now names Style D, the `new-page` starters, Taha's rulebook and `DESIGN.md` as the full reference.
- New rules: Kit Controls (Dropdown/DatePicker, no native select or date inputs), Looks Generated (no gradients or emoji
  icons, enforced by `check:code-health`) and Reuse First (`DESIGN.md` › More shared pieces).
- New dos and don'ts: start from the starters, every data screen has its four states, check the six widths; no
  "looks generated" habits; no native select or date inputs.
- The primary button no longer claims a trailing arrow by default (it shows one only with `showChevron`), and its example
  reads "Start delivery", an action that moves to the next step, instead of "Create quote".

No app code changes. Proof: the file parses as JSON; the diff is 18 lines added and 8 removed, with the hand formatting kept.
Not verified: an Impeccable audit run reading the new file (the plugin is on Mason's computer only).
