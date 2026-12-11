# Accounts and email layer: security review

Independent review of `src/lib/auth`, `src/lib/email`, `src/lib/limits`, `src/app/(auth)`, `src/app/auth/confirm`, `src/app/email/unsubscribe` and `src/proxy.ts`, finished 2026-12-11. **None of the findings below has been fixed yet.** Findings 1 to 6 must be resolved before sign-up is opened to the public. Line numbers refer to the code as committed with this report.

SECURITY REVIEW: accounts and email layer, the repository

## Checks run (no files edited)
- npx tsc --noEmit: exit 0.
- npx eslint on every file under review and both test files: exit 0, no output.
- npx vitest run tests/unit/accounts.test.ts: 53 passed.
- npx vitest run --config vitest.integration.config.mts tests/integration/accounts.test.ts: 37 passed (14 s). Row counts of auth.users, auth.sessions, auth.one_time_tokens and all 45 intel tables were identical before and after; Mailpit was empty afterwards.
- psql SELECTs: privileges, policies, constraints, foreign keys, columns.
- curl to the local auth API: GoTrue v2.199.0, disable_signup false, mailer_autoconfirm false, ES256 signing keys. Two experiments each created one throwaway account through the local admin API and deleted it again (auth.users back to 0).
- Not run: next build / next dev (not allowed). HTTP status codes, production bundling of src/proxy.ts and Vercel behaviour are therefore unverified. Hosted-project settings and the previous application's schema are not visible locally.

## Findings (most severe first)

1. [critical] A stranger's typed password survives confirmation, and confirmation happens on a plain GET
Where: src/lib/auth/flows.ts:401 and :419 (typed password stored on the unconfirmed account, signup link emailed), :680 (resend keeps it); src/app/auth/confirm/route.ts:15-31 (GET calls verifyOtp).
Wrong: flows.ts:36-37 promises that a password typed by someone who has not proved ownership never becomes the password of an account another person confirms. Only the second sign-up honours it (flows.ts:383). The first sign-up keeps the typed password, and the link is consumed by any GET with no click; the HEAD handler (route.ts:37) covers HEAD probes only. docs/notes/SUPABASE_NOTES.md:419-423 and :479-482 warn about both.
Scenario: attacker submits sign-up with victim@corp.example and password P. The victim's mail gateway fetches the link, or the victim clicks it. Attacker signs in with P. Reproduced on local GoTrue v2.199.0: createUser(P), signup link, /verify by a party that never knew P, then the password grant with P succeeds. The attacker creates an API key (src/lib/auth/api-keys.ts:149-150 needs only a session with a confirmed address); it survives the owner's later password reset (flows.ts:779-798 ends sessions, not keys). If the address is on ADMIN_EMAILS and has no account yet (true locally: owner@example.test, 0 rows), the same sign-in grants the operator role (finding 2). The same GET also burns confirmation and reset links for customers whose mail is scanned (they land on link_expired), allows login CSRF with an attacker's link, and lets third-party sign-ups count as verified referrals (+2 research runs a day each, cap 10: src/lib/limits/usage.ts:31, :90-92).
Fix: GET renders a page with a button; a POST server action calls confirmLink. Never keep a password typed before confirmation: create every account with randomPassword() plus li_choose_password (flows.ts:383-394 already does this), or confirm with a recovery-type link (verified locally: it clears the typed password). Same in resendConfirmation. Revoke API keys when a password is set through an emailed link.

2. [major] Operator role is granted automatically from ADMIN_EMAILS and never withdrawn
Where: src/lib/auth/actor.ts:41-44; src/lib/auth/admin.ts:19-31, :39-56.
Wrong: any account with email_confirmed_at set and a listed address becomes admin on its next request, including during a page render. isAdmin reads only intel.user_roles, so delisting an address removes nothing.
Scenario: (a) finding 1. (b) If the hosted project has "Confirm email" off (unverified; on locally), POST /auth/v1/signup with the public anon key creates a confirmed account for a listed, unregistered address: admin without mailbox access. (c) An operator who leaves stays admin until someone deletes the row by SQL. Admin means unlimited paid usage (usage.ts:87) and every requireAdmin page.
Fix: grant explicitly (script or an existing admin, audited); also require isListedAdminEmail(email) at check time so delisting revokes; no grant while rendering.

3. [major] Two requests reveal whether an address is registered
Where: src/lib/auth/flows.ts:515-519 with :401.
Wrong: the comment says email_not_confirmed "tells a stranger nothing". A stranger who just signed the address up knows the password.
Scenario: signUp(X, P), then signIn(X, P). "Please confirm your email address first" means X had no account; "Email or password is incorrect" means it did. Verified locally (email_not_confirmed versus invalid_credentials) and asserted by tests/integration/accounts.test.ts:404-411 and :465-466. Cost: 5 addresses an hour per IP by default; each miss leaves a junk unconfirmed account in the shared project and emails a stranger. Contradicts docs/ARCHITECTURE.md:237.
Fix: removed by finding 1's "no typed password before confirmation". Otherwise answer with the generic message and email the mailbox a fresh confirmation.

4. [major] One visitor can exhaust the auth server's shared per-IP budget; valid links then show as expired and sessions are dropped
Where: src/lib/auth/flows.ts:551, :570-583 (any well-formed token reaches verifyOtp; a 429 becomes "expired"), :511, :711; src/lib/limits/rate.ts:37; src/proxy.ts:78-91.
Wrong: every auth call comes from the app's servers, so the auth server's per-IP limits (local config: 30 verifications, 30 sign-ins, 150 token calls per 5 minutes, supabase/config.jsonc:237-241) are one bucket for all customers. docs/notes/SUPABASE_NOTES.md:66-67 names this trap; nothing mitigates it.
Scenario: GET /auth/confirm?token_hash=<56 hex>&type=signup 30 times from one address, then from a second: /verify stays at 429 and every customer's real link redirects to /login?notice=link_expired. With the token budget drained through sign-in attempts, the proxy's refresh gets 429; auth-js treats that as final and removes the session once the access token has expired (node_modules/@supabase/auth-js/dist/main/GoTrueClient.js:4362-4380, lib/fetch.js:32-34), and proxy.ts:80-86 deletes the cookies. Not exercised: it would block the shared local auth server for 5 minutes.
Fix: sign emailed links (HMAC over token_hash, type, next, expiry) and check that before calling the auth server, which also stops this route redeeming link types the app never issues (flows.ts:78); report 429 as "busy, try again"; in the proxy do not apply cookie removals after a 429 or 5xx; cap password grants app-wide below the auth budget; decide with the project owner on Sb-Forwarded-For or higher limits.

5. [major] The lockout, the sign-up switch and the password-change rule exist only in this app; the auth API behind them is public
Where: src/lib/auth/flows.ts:455-460, :504-507, :766-774; src/lib/auth/profile.ts:31-64 with supabase/migrations/0006_security.sql:66-67.
Scenario: (a) Password guessing straight at {SUPABASE_URL}/auth/v1/token?grant_type=password with the public anon key never touches signInPerEmail. (b) usage.signupsOpen=false and signupsPerIpPerHour do not stop new customers: POST /auth/v1/signup creates the account (disable_signup is false locally), the project's own email confirms it, and signIn creates the profile (flows.ts:335) with full daily allowances. (c) A holder of a session token can PUT /auth/v1/user {password} without the current password (config.jsonc:263-266), bypassing flows.ts:766-774. (d) A customer can PATCH their own intel.profiles row through PostgREST: display_name, business_context, timezone, focus and last_seen_at have no database constraint (psql), so the zod rules do not apply, and focus is not in profilePatchSchema at all. accounts.test.ts:1147-1148 shows the direct PATCH succeeds. Impact of (d) today stays within the customer's own row (src/lib/research/runs.ts:804-807 truncates).
Fix: project-level decision (CAPTCHA or a password-verification hook for per-account lockout; require current password); apply signupsOpen and the per-IP limit when an account without an intel profile first signs in; drop UPDATE grants the app does not use (updateProfile writes with the service client, profile.ts:140) or add CHECK constraints.

6. [major, needs product confirmation] "Delete my account" deletes or deactivates the identity the previous application also uses
Where: src/lib/auth/flows.ts:933-937.
Wrong: the hard delete removes the shared auth user and whatever of the other application cascades from it. When that application's rows block it, the code deliberately soft-deletes, ending the customer's access there while its rows stay. docs/ARCHITECTURE.md:244 asks for this; docs/notes/SUPABASE_NOTES.md:56-57 says it must be a product decision. The legacy schema is not present locally, so the cascade is unverified.
Scenario: a customer of the previous application tries this product, deletes the account here, and irreversibly loses the other product's login.
Fix: confirm explicitly and say it in the confirmation text; for accounts that predate this app (isLegacyAccount, flows.ts:296) remove intel data and block the account here instead.

7. [minor] safeNextPath's blocked list is bypassed by percent-encoding one letter
Where: src/lib/auth/redirects.ts:57-60, :89.
Wrong: isBlocked runs on the undecoded pathname only, so "/%61uth/confirm?token_hash=T&type=signup" is returned unchanged. Next's production router also matches the decoded path (node_modules/next/dist/server/lib/router-utils/filesystem.js:549-655).
Scenario: attacker sends /login?next=/%2561uth/confirm%3Ftoken_hash%3D<own token>%26type%3Dsignup. The victim signs in with their own password and is silently switched into the attacker's account. Derived from the code; not run against a server.
Fix: apply isBlocked to every decoded form. tests/unit/accounts.test.ts:117-124 has no encoded case.

8. [minor] Rate-limit rows are never deleted
Where: supabase/migrations/0001_core.sql:141-147, :164-166; src/lib/auth/flows.ts:901.
Wrong: nothing in src or the migrations deletes from intel.rate_limits except account deletion. Each bucket gets a new row per window, including for refused requests: one a minute per active API key, one per address or email an attacker tries. flows.ts:901 deletes with like '%<id>%', which cannot use the primary key.
Scenario: unbounded growth; once that scan exceeds the Data API statement timeout (8 s per SUPABASE_NOTES.md:78) the purge fails at its last step and the account can no longer be deleted.
Fix: scheduled delete of windows older than two days (the index exists); delete exact bucket names.

9. [minor] One-click unsubscribe is rate-limited before the signed token is checked
Where: src/app/email/unsubscribe/route.ts:43-50 (token checked at :62); rate.ts:41.
Scenario: mail providers post from few addresses (IPv6 is counted per /64). After 120 in 10 minutes, valid requests get 429 and the customer stays subscribed. accounts.test.ts:1229-1234 asserts exactly that.
Fix: verify first; limit only requests with an invalid token.

10. [minor] API-key limits can be sidestepped
Where: src/lib/auth/api-keys.ts:283, :148-192, :204-222, :273-276, :238-245; admin.ts:73-74.
Wrong: the limit is per key, so 10 live keys give 10 times apiRequestsPerMinute, and create/revoke have no limit, so every new key starts a fresh bucket. Unknown keys are never limited. Any transient admin-API error is cached as "no account" for 60 s and answered 401 "not valid".
Fix: count per account; limit key creation and failed keys per address; answer 503 uncached on lookup errors.

11. [minor] Looking an address up with a recovery link changes state
Where: src/lib/auth/flows.ts:359, :660, :383; rate.ts:30-36.
Wrong: each sign-up or resend for a registered address replaces its outstanding recovery or magic link (verified locally: the earlier link answers otp_expired), including one just sent by the previous application. flows.ts:383 overwrites the password of any unconfirmed account, including a sign-up pending in the previous application, and per the comment at :381-382 cancels its link. The limits allow 4+3+3 emails an hour to any address, about 240 a day to someone who never signed up.
Fix: read-only lookup (service-role-only SQL function on auth.users); one combined per-recipient daily cap.

12. [minor] Anyone can lock a customer out of password sign-in
Where: rate.ts:32; flows.ts:506-507.
Scenario: 8 wrong guesses per 15 minutes from any address; the right password is then refused too (asserted at accounts.test.ts:567-570).
Fix: count per email plus network with a higher global cap, or have the lockout email a sign-in link.

13. [minor] clientIp trusts the first X-Forwarded-For entry
Where: src/lib/limits/rate.ts:120-127.
Wrong: correct on Vercel (the documented target), spoofable behind any other proxy or locally, which voids every per-IP limit; without the header all visitors share the bucket "unknown".
Fix: use the platform's own header; make trust explicit in configuration.

14. [minor] Account deletion leaves traces and removes one public row type
Where: src/lib/auth/flows.ts:871, :901, :943, :952, :869; src/lib/email/send.ts:84.
Wrong: provider_calls keeps run_id, job_id and tool_calls (the search queries made for the customer's research; src/lib/xai/ledger.ts:137-151). api:key:<id> counters are not matched. The user id is written to system_events when deletion fails or falls back. send.ts:84 re-inserts an email_log row with the real address if the account vanished during a send. :869 deletes ranking_entries although the foreign key says "set null" and the function comment says such rows stay.
Fix: clear run_id, job_id and tool_calls on the customer's ledger rows; redact on the 23503 retry; decide on ranking entries.

15. [minor] Essential account emails get one attempt
Where: src/app/(auth)/actions.ts:42-46; flows.ts:267-280; send.ts:153-167.
Wrong: after() is best effort (docs/notes/NEXT_CONVENTIONS.md:927-930). A provider error or a stopped function loses the confirmation or reset email while the page says "Check your email". A durable queue with an email handler exists (src/lib/jobs/handlers/email-send.ts).
Fix: enqueue.

16. [minor] APP_SECRET falls back to the service-role key
Where: src/lib/env.ts:55-57.
Scenario: rotating that key (its deprecation is noted at SUPABASE_NOTES.md:113) silently invalidates every unsubscribe link already sent and re-keys all limit buckets.
Fix: require APP_SECRET in production and report it in env.status().

17. [minor] The cookie Secure flag and every email link depend on a silent fallback
Where: src/lib/supabase/server.ts:26; env.ts:34-40.
Scenario: outside Vercel, a missing NEXT_PUBLIC_SITE_URL yields http://localhost:3000: session cookies without Secure and email links to localhost, with no error.
Fix: fail in production when the site address is missing or not https.

18. [minor] Proxy matcher is broader than the in-function check and untested
Where: src/proxy.ts:121, :28-31, :58, :4-8.
Wrong: the matcher excludes every path with a dot anywhere; isSkipped looks at the last segment only. Such pages get no session refresh, and a browser-sent x-li-path is passed on (harmless only because safeNextPath filters it). Tests call proxy() directly (accounts.test.ts:1328-1341). proxy.ts imports four modules that begin with import "server-only", against docs/notes/NEXT_CONVENTIONS.md:122; the dev bundle in .next/dev compiled, a production build was not run.
Fix: one rule in both places; test config.matcher; confirm with next build.

19. [minor] Tests that assert less than their names say, or assert the defect
Where: tests/integration/accounts.test.ts and tests/unit/accounts.test.ts.
- :404-411 asserts the enumeration oracle; :1229-1234 asserts that a valid unsubscribe is dropped.
- :660-673 "without asking the auth server" has no spy, and a well-formed junk token does reach it.
- :134 sets every time floor to 0; :601-606 times one unknown address only, so "same time either way" is untested.
- :1063-1073 cannot tell the explicit purge from the foreign-key cascade, and covers neither the soft-delete fallback nor about a dozen tables.
- :150-152 gives "session" actors the service client, so getProfile and listApiKeys never run under row-level security.
- :735-761 tests the admin grant directly, never through sign-up and confirmation.
- Unit :196-205 "without leaking anything" checks status codes only.

20. [minor] Tests that can disturb others on the shared local stack
Where: tests/integration/accounts.test.ts:328-329, :1082-1083, :76-77.
Wrong: afterAll deletes email_log and audit_log rows by kind and time window, not by ownership, so it removes anyone's account-deletion rows from that window. :1082-1083 expects exactly one such row and fails if someone else deletes an account meanwhile. Each run spends about a dozen sign-ins and verifications of the machine-wide auth budget, so parallel runs get 429.
Fix: tag the rows the file creates and delete those; assert on the tagged row.

## Verified as correct
- Identity always comes from auth.getUser() (actor.ts:57, flows.ts:921) or verified claims followed by a server-checked call (flows.ts:754-779). No action or route accepts a user id; the only hidden field is next.
- No path found where one customer reads or changes another's rows: RLS on 45 of 45 intel tables, anon has no schema usage, every intel function is executable by postgres and service_role only (take_rate_limit is not callable by customers), key_hash is not selectable, each data function filters by actor.userId.
- requireAdmin answers "not found"; API-key actors are never admin; the verified flag comes from email_confirmed_at, not user metadata.
- No cross-origin result from safeNextPath; email links are built from env.siteUrl(), never the Host header.
- Emails: every interpolation escaped, only http(s) links, single-line subject, validated recipient, JSON transport (no header injection).
- API keys: CSPRNG with rejection sampling (about 186 bits), only SHA-256 stored, constant-time compare, shown once, only the prefix logged.
- Unsubscribe tokens: HMAC-SHA256 with a purpose-derived key, canonical encoding, constant-time check, bound to user and category; GET changes nothing.
- Limits: atomic SQL, hashed bucket names, IPv6 per /64, taken before the auth call in sign-up, sign-in, forgot, resend, confirm and password check.
- Next.js: cookies() and headers() awaited, cookie writes only in actions and route handlers, no segment config, "use server" file exports only async functions, io() before the client is created.
- Supabase: generateLink and verifyOtp types match; a recovery link clears a pre-confirmation password on GoTrue v2.199.0, so forgot-password is safe on that version; signOut uses scope local; no auth settings touched; no trigger relied on.
- Deletion covers all 22 foreign-key columns to auth.users plus jobs, audit rows, counters and referral visits, after a password re-check.
- The integration tests left no rows, accounts or mail behind on a passing run.
