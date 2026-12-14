# Password recovery screens

## Outcome and authority

Fix #3356, #3357, #3359, #3360 and #3364 on staging after #3365 and #3362 (verified merges 185cee649b and a0d687ac71 in base c7fa172c13). The public recovery routes in `src/App.tsx` keep the existing Supabase recovery email call, token-bound password write and AuthContext sign-out. Only the account whose recovery token the server accepts can have its password changed. The UI sends the submitted password with that token. The recipient address comes from explicit form submission. Changes are limited to the two auth screens, their shared recovery helper, and their tests. The risk is showing feedback or navigating after the visitor has moved to a different screen or account. Shipping requires compliance, security, Luna, and Sol review.

## State and failure

- Lock both password inputs while an update is pending. Allow correction after an actionable rejection.
- Accept a password result only while its recovery attempt is current. The existing auth event listener can invalidate an attempt before React renders a switched account. Keep the completed screen tied to the recovery account in the same auth listener until its two-second redirect. If an account switch or sign-out interrupts a pending save or redirect, show a neutral recovery screen with links to request a new link or leave. It explains that a save already sent may still have completed for the original account.
- Allow only one sign-out from the check screen at a time. When the visitor leaves the check screen by any route, settlement of sign-out leaves the newer screen alone, including any email entered after Request New Link. A sign-out completed on the check screen still returns to Sign In.
- Back links on the expired and interrupted screens and both forgot-password views target Home with a signed-in session and Sign In without one, including while a session is being checked. Update the link when a session becomes available.
- Email stays editable during one in-flight request. Confirm the address actually submitted. If a correction is present at settlement, leave the corrected draft ready for an explicit send, with feedback naming the address used for the first request. Send stays visibly disabled while a request is pending, including Enter from the email field. A later request requires an explicit submit, and editing never sends one. A failed request leaves the draft available for retry.

## Proof cases

Exercise the public routes in the running local app with synthetic auth responses. Verify that a delayed save locks both fields and still uses the original bearer token. Use a second tab to switch accounts during a pending save. Confirm that the interrupted screen suppresses the old result. Cover account changes during the success countdown and late unconfirmed results in automated tests. Verify that a pending sign-out leaves the replacement email form alone, Back links match session state, and the corrected address requires a deliberate second send. Check unchanged-account success and error recovery. The browser proof uses the existing auth client with controlled network responses. The auth service and real email delivery are outside this UI change.
