## 2026-12-15 - Payment duplicate warning hardened; unit conversions must be real numbers (v0.5.0 apply review 2)

- The "Record Anyway" confirmation on a possible duplicate payment now only works if the database itself issued the warning. Staff see no change.
- Editing, voiding or returning a payment or prepay credit now waits for any payment being saved for the same customer at that moment (and the other way round), so the duplicate check never works from out-of-date information.
- A unit conversion factor must be a real, non-negative number, and a quote line's $/acre and oz/acre are left blank rather than saved as a broken value.
