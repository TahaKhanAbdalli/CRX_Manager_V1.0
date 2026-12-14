# Sign out when the server hangs (#3057)

Current staging read: c7fa172c13. #2977 and #2978 landed together in #3062. The device-only fallback from that PR is the behavior to preserve.

## Outcome and authority

Tapping Sign out sends the usual global logout. When that logout request stalls, its browser fetch is aborted after three seconds and the existing device-only fallback clears this browser's stored session. The fallback also uses a bounded logout request. Supabase's installed SDK deletes local storage and emits SIGNED_OUT before the fallback request is sent. A timed-out logout does not confirm server revocation. This changes the logout transport in src/lib/db.ts and orders same-tab login behind pending logout in src/contexts/AuthContext.tsx. Supabase continues to own credentials, storage removal and the server's revocation decision.

## Timing and failure

- Only POST requests to the configured Supabase Auth logout endpoint get this deadline. The installed SDK sends these requests without a signal. A previously supplied signal and all unrelated request options keep their existing behavior.
- A successful global logout takes the normal path. An HTTP error, offline error or timeout takes the existing fallback. The timer aborts the network request itself, so an abandoned response cannot later complete the original SDK call.
- The Login page appears immediately. A new password sign-in in that tab gets an immediate retry message while the SDK calls are pending. The old sign-out flag stays in force until an explicit sign-in can proceed. A duplicate sign-out shares the SDK result. Existing marker cleanup runs independently of the password sign-in check. The three-second request budget matches the requested short wait. The continued refresh or another tab changing accounts are separate pre-existing paths tracked as related work in #3060. A pending refresh before logout begins and browser suspension are outside the logout request's deadline.

## Proof

- Sign into the private Docker app as an invented user, intercept both logout calls in Playwright and leave them pending while the browser is online and click the regular Sign Out button. Login appears, the stored session disappears within a few seconds even while the fallback's network request hangs, and a reload shows Login. An explicit sign-in works afterward. A focused AuthContext test checks that a sign-in submitted while the old logout is pending reports that sign-out is still finishing, makes no password request, then succeeds on retry.
- Check the normal logout against the same local server. The browser tests exercise the real fetch wrapper and SDK. The auth-context suite covers an offline exception and a reported global error.
- Delivery is one ready staging PR with compliance, security, Luna and Sol review. Before release, revert the staging PR if rollback is needed.

## Plan review

Claude Opus challenged the contract and did one targeted recheck before implementation. The design preserves the three-second deadline only for an already-started logout, returns immediately on an overlapping sign-in, keeps the old session suppressed during sign-out, and keeps the local cleanup outside the sign-in check. The local browser proof checks the actual transport and stored session. Related issues with token refresh and another tab are tracked in #3060.
