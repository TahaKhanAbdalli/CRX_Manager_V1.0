# Office completion with optional weather and gallons (#3323)

## Goal

Office staff can complete an at-completion job with any or all optional numbers blank. A typed zero and other valid numbers survive completion and reloading. The form keeps an unfinished number in view for correction before confirmation.

## Rules

- In `src/pages/JobDetail.tsx`, use the browser's number validation in the completion dialog and allow decimals. At the existing `complete_job` call, send null for a blank wind speed, temperature, humidity or actual gallons value. Send entered numbers as before, including zero, and preserve wind direction and notes.
- The app still uses the same signed-in caller, separate start call for a scheduled job, completion call, and retry key. PostgreSQL still checks who can complete the job and records completion, application data and stock together. With the old bug the scheduled start could succeed while completion rolled back. An already-started job uses the same completion button after rollout.
- The existing database accepts null for these values and the phone sends null already. An old app tab can still reproduce the error until it loads the new build.

## Proof cases

- On staging code at `130659409b`, the local admin completed the form with all four numeric inputs blank. The API returned HTTP 400 with PostgreSQL code `22P02`. The job stayed started and there was no application record. A form with all four numeric inputs filled completed and the saved values were visible after reload.
- On the candidate, type a lone minus in the office dialog and confirm that it cannot open the final confirmation. Clear the value and complete an invented started job with all four number boxes blank. Complete an invented scheduled job with zero wind, a negative fractional temperature, blank humidity and fractional gallons. Verify the submitted values and text, the completed status and one application record per job, plus what the reopened screen shows.

The initial and targeted Opus plan challenges called for native validation, the malformed-input regression case, and proof of the separate start. The issue does not set new numeric limits or change how office staff handle already-started jobs.
