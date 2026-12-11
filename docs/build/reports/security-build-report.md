SECURITY BUILD REPORT: account security fixes and sign-in screens (phase 3)

STATUS
All 20 findings in accounts-security-review.md are fixed, and every sign-in screen is built. Nothing is stubbed and no external service was called.

FILES WRITTEN
- Migration: supabase/migrations/0010_account_security.sql (applied twice to the local database; its checks passed both times).
- Libraries:
  - src/lib/auth/: accounts, actor, admin, api-keys, check-email, clock, errors, flows, form-state, index, links, profile, proxy-helpers, redirects, request-meta, session-cookie
  - src/lib/limits/: index, ip, rate, rpc, usage
  - src/lib/email/: index, layout, preferences, send, templates, transport, unsubscribe
  - src/lib/referrals/record.ts, src/lib/supabase/server.ts, src/lib/env.ts (additive changes only), src/proxy.ts
- Pages:
  - src/app/(auth)/: signup, login, forgot-password, check-email, reset-password, plus layout and actions
  - src/app/auth/confirm/: page.tsx and actions.ts. route.ts is deleted, so opening a link changes nothing.
  - src/app/email/: unsubscribe/route.ts, preferences/page.tsx and actions.ts
- Components: src/components/auth/ (12 components).
- Script: scripts/admin/grant-operator.ts.
- Tests: tests/unit/accounts.test.ts, tests/unit/auth-security.test.ts, tests/integration/accounts.test.ts.

KEY EXPORTS
- flows.ts:
  - signUp, resendConfirmation, requestPasswordReset, signIn, confirmEmailLink, updatePassword and deleteAccount, each taking (input, meta, deps?)
  - passwordFormMode(now)
  - accountDeletionPlan(actor)
  - signOut()
- admin.ts: setOperatorRole(email, "grant"|"revoke", changedBy?), isAdmin(userId, account?), operatorAccess({hasRoleRow, email, emailVerified}).
- links.ts: signEmailLink(input, now), verifyEmailLink(params, now), emailLinkParams(read).
- limits: takeLimit, peekLimit, clientIp, accountBucketNames, purgeOldRateLimits(maxRows?).
- email: readEmailPreferences, saveEmailPreferences, and sign/verify functions for unsubscribe tokens.
- env: env.status(), env.configProblems().
- Actions: signUp, signIn, signOut, forgotPassword, resendEmail, resetPassword, deleteAccount, confirmEmailLink and saveEmailPreferences, each ending in "Action".

DECISIONS AS BUILT
- Sign-up and confirmation:
  - Sign-up asks for an email and an optional first name.
  - New accounts get a random password and are marked as needing to choose one.
  - The confirmation link opens a page with a button; nothing happens until it is pressed.
  - After confirming, the person chooses their password.
- Setting a password through an emailed link revokes the account's API keys and ends its other sessions.
- Every flow gives the same answer whether or not an account exists.
- Emailed links carry an HMAC signature.
- Operator access requires both the role row and the address in ADMIN_EMAILS.
- Rate limits apply per email, per network and across the whole app, and mail to each recipient is capped.
- When the auth server answers 429, people see "We're busy, please try again in a minute", and the proxy keeps their cookies.
- signupsOpen and the per-IP limit apply at first sign-in.
- Write grants for customers are revoked and CHECK constraints added.
- Deletion: legacy accounts are closed and can be reopened. Other accounts are hard-deleted, and their rate-limit buckets are deleted by exact name.
- Essential emails are awaited.
- The client IP is trusted only on Vercel.
- In production, a missing APP_SECRET or a non-https site address is reported.
- Default limits:
  - 5 password sign-ins per minute across the app (AUTH_PASSWORD_SIGNINS_PER_MINUTE)
  - 5 link checks per minute across the app (AUTH_LINK_VERIFICATIONS_PER_MINUTE)
  - 10 API keys created per hour

CHECKS RUN (real results)
- npx tsc --noEmit: 0 errors.
- eslint on all my files: clean.
- Unit tests: 85/85, three consecutive passing runs.
- Integration tests: 36/36, two consecutive passing runs on local Supabase with the fake provider.
- After the runs, no test users, rate-limit rows or orphan profiles were left. The purge test runs inside a transaction that is rolled back.

UNVERIFIED / LEFT OUT
- next build and next dev were not allowed, so the pages and the proxy matcher are unverified in a real build. The matcher was unit-tested through Next's compiler.
- No page was rendered in a browser.
- The 503 response when an API-key lookup fails has no test.
- On hosted Supabase, the SECURITY DEFINER functions in 0010 assume the postgres role can read auth.users. This holds locally.
- Other sessions are ended with signOut({scope:"others"}), because the auth server has no admin sign-out by user id.
- The client IP is not forwarded to the auth server.

ASSUMPTIONS ABOUT OTHER LAYERS
- Others build /welcome and /today.
- getPolicy() in @/lib/settings/store supplies signupsOpen.

CHANGES NEEDED IN FILES I DON'T OWN
1. Regenerate src/lib/supabase/database.types.ts to pick up the 0010 functions and profiles.closed_at.
2. The admin dashboard should show env.configProblems().
3. Daily housekeeping should call purgeOldRateLimits().
4. The settings page should embed:
   - DeleteAccountForm with plan={await accountDeletionPlan(actor)}
   - PasswordForm with mode="change"
   - SignOutButton, or pass signOutAction as AccountMenu's signOut prop
5. Error boundaries should show the busy message for AuthUnavailableError.
6. Optional: research/allowance.ts can pass the account to isAdmin(userId, account) to save a lookup.
7. The stale .next/dev/types/validator.ts may still reference the deleted route; next typegen refreshes it.

GRANT-OPERATOR USAGE
npx tsx --conditions=react-server scripts/admin/grant-operator.ts grant|revoke <email>
- Prints only "granted", "revoked" or "no such account".
- Wrong usage exits with code 2.
- The address must also be in ADMIN_EMAILS.

PRODUCTION SETTINGS
Supabase Auth:
1. Keep "Confirm email" on.
2. Set the OTP/link expiry to 3600 seconds or less.
3. Turn on "Secure password change".
4. Turn on CAPTCHA, or a password-verification hook.
5. Keep custom SMTP through Resend.
6. Raise the auth rate limits for sign-ins and verifications, because every visitor reaches the auth server from the app's own IP. Raise both AUTH_*_PER_MINUTE variables to match.

Vercel Production variables (Project Settings > Environment Variables):
- APP_SECRET: random, at least 32 bytes.
- NEXT_PUBLIC_SITE_URL: https.
- ADMIN_EMAILS
- RESEND_API_KEY
- EMAIL_FROM
- The three Supabase keys.

I did not request any credential. Ask for each value separately when deploying.

## Review

DEFECTS FOUND AND FIXED
1. Password reset broken for accounts of the other Legiit service (src/lib/auth/actor.ts:97-98, src/lib/auth/flows.ts `passwordFormMode` ~983-1022). Here, a newcomer means a confirmed account with no intel profile. When one used our "Forgot password" link, /reset-password said "ask for a password email". `getSessionState` returned signed_out for every account without a profile, so the form never appeared and the visitor was stuck in a loop.
   - Fix: `signed_out` may now carry an optional `newcomer` session (no profile, not closed). `passwordFormMode` shows "reset" for a newcomer only when the session came from an emailed link within the hour. `updatePassword` then admits the account (sign-up checks, profile).
   - `requireActor` and AppGate behave as before.
   - Verified: the new integration test "a password email for an account that has not used this product yet" fails with the fix reverted (mode "signed_out") and passes with it. It also proves for the first time that a recovery session counts as proof of opening the link.
2. "Expired" shown when the auth server was busy (flows.ts `updatePassword` ~904). A 429 or 5xx from `getClaims` (fetching signing keys) was answered "That link has expired", which breaks decision 3.
   - Fix: it now answers busy or unavailable, and `passwordFormMode` treats outages as "unavailable" too.
   - Verified: a new unit test fails with the line removed.
3. Stale follower counts after deletion (flows.ts `purgeCustomerData` / `recountFollowers` ~1050-1095). Account deletion removed the customer's topic follows without recounting `topics.follower_count`, so topic lists overstated followers.
   - Fix: each topic is recounted, best effort, so a failed count never blocks the deletion.
   - Verified: a new assertion in the close-account integration test.
4. Finding 19 gaps that were still open:
   - Added a test of reads under row-level security: `getProfile` and `listApiKeys` with a real session client. The customer's own rows come back, and another customer's rows behave like missing rows.
   - Added a test that forgot-password waits the same minimum time for a registered and an unknown address.
5. Comments in src/proxy.ts:119 and src/lib/auth/proxy-helpers.ts:19 pointed to a test file that does not exist.

FOUND, NOT FIXED
- Pre-account takeover through the project's own auth API. Someone can call POST /auth/v1/signup with a typed password, and the project's own confirmation link verifies on a plain GET. Such an account, not created here, still reaches this product. At first sign-in the app cannot tell it from a genuine legacy account. This is a project-level fix: CAPTCHA, and turning off public sign-up on the auth API if the previous application does not need it.
- The confirm button switches whoever is signed in into the account the link belongs to. This needs social engineering, and the POST is origin-checked. Showing the account's address on the page would be a product decision.
- The welcome email greets the customer by the first name typed in the sign-up attempt that was confirmed (letters only, 40 characters). Low risk.
- The default app-wide caps (5 password sign-ins and 5 link checks a minute) will show "busy" under modest load. Raise both variables when deploying.
- If clearing the choose-password mark fails and the customer retries with the same password, the auth server says "same_password". They must choose a different one. Minor.

CHANGES NEEDED IN FILES I DO NOT OWN
- Same as the builder's list. database.types.ts is still not regenerated, so `callIntelFunction` remains in place.
- Consumers of `SessionState`: `signed_out` may now carry `newcomer`, and it must never be treated as signed in. `requireActor` and AppGate already don't.

CHECKS (final state)
- npx tsc --noEmit: 0 errors across the whole project.
- eslint on every owned file: exit 0.
- Unit tests (accounts, auth-security): 86/86, run twice.
- Integration tests (accounts.test.ts): 38/38 on two consecutive runs.
  - Earlier: 37/37 before the last test was added.
  - One deliberate failing run with fix 1 reverted.
  - Afterwards: 0 test users, topics or rate-limit rows left.
- Not run: next build and next dev (not allowed).
