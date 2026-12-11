# Accounts and email layer: build report

Final report of the build of the accounts and email layer, 2026-12-11. Read together with `accounts-security-review.md`.

## Files written (all on my list; nothing else touched)
src/lib/supabase/server.ts; src/proxy.ts; src/lib/auth/{errors,form-state,redirects,actor,profile,admin,flows,api-keys,index}.ts; src/lib/limits/{rate,usage,index}.ts; src/lib/email/{transport,send,layout,templates,unsubscribe,index}.ts; src/lib/referrals/record.ts; src/app/auth/confirm/route.ts; src/app/email/unsubscribe/route.ts; src/app/(auth)/actions.ts; tests/unit/accounts.test.ts; tests/integration/accounts.test.ts.

## Exports
- server.ts: userClient(): Promise<Db>; clearSessionCookies(); sessionCookieOptions(); isSessionCookieName(name); SESSION_COOKIE_NAME ("li-auth").
- proxy.ts: proxy(request, event): Promise<NextResponse>; config.matcher.
- actor.ts: type Actor; getActor(): Promise<Actor | null>; requireActor(); requireVerifiedActor(); requireAdmin() (notFound).
- profile.ts: ensureProfile(actor); getProfile(actor); updateProfile(actor, patch: unknown): Promise<UpdateProfileResult>; profilePatchSchema.
- admin.ts: isAdmin(userId); grantAdminIfListed({ userId, email, emailVerified }); getAccount(userId).
- flows.ts, each (input: unknown, meta: RequestMeta, deps?: Partial<FlowDeps>): signUp, requestPasswordReset, resendConfirmation -> MessageResult; signIn -> SignInResult; updatePassword, deleteAccount -> RedirectResult. Also signOut(deps?); confirmLink({ tokenHash, type, next? }, meta, deps?) -> ConfirmLinkResult; the zod schemas. FlowDeps.sessionClient defaults to userClient.
- api-keys.ts: createApiKey(actor, input); listApiKeys(actor); revokeApiKey(actor, keyId); actorFromApiKey(request, scope): Promise<Actor> (throws ApiError 401/403/429/503); apiRateLimit(actor).
- redirects.ts: safeNextPath(value: unknown, fallback = "/today"); loginPath({ next?, notice? }). errors.ts: ApiError, isApiError. form-state.ts: FormState (plus optional code), IDLE_FORM_STATE, passwordProblem(password, email?).
- limits: takeLimit(bucket, { limit, windowSeconds, cost? }); peekLimit; clientIp(headers); buckets; AUTH_LIMITS; checkAllowance, consumeAllowance, refundAllowance (actor, kind); listAllowances(actor); dailyLimit; allowanceMessage.
- email: sendEmail(input): Promise<SendEmailResult>; deliver; renderEmail; escapeHtml; templates confirmEmail, alreadyRegistered, resetPassword, welcome, researchComplete, digest, contentAlert, accountDeleted; signUnsubscribeToken, verifyUnsubscribeToken, unsubscribeUrl, applyUnsubscribe.
- referrals: recordReferralVisit(code, ip); attachReferral(newUserId, code); markReferralVerified(userId); resetUnverifiedReferral(userId); normalizeReferralCode.
- Routes: GET and HEAD /auth/confirm; GET and POST /email/unsubscribe.
- Actions, (prevState, formData) -> Promise<FormState>: signUpAction, signInAction, forgotPasswordAction, resetPasswordAction, resendConfirmationAction, deleteAccountAction (extra); signOutAction.

## Checks run on the final files
- npx tsc --noEmit: exit 0, no errors. Earlier runs showed three errors, none in my files: "@/lib/jobs/queue" missing in src/lib/agents/requests.ts and src/lib/research/dispatch.ts, "@/lib/jobs/registry" missing in tests/support/drain.ts. They went away when those modules appeared.
- npx eslint on all 26 of my files: 0 errors, 0 warnings.
- npx vitest run tests/unit/accounts.test.ts: 53 passed.
- npx vitest run --config vitest.integration.config.mts tests/integration/accounts.test.ts: 37 passed, against real GoTrue, PostgREST and Mailpit. It covers every case in the brief. It also calls the proxy and the unsubscribe route directly, and runs sign-up, confirm, sign-out, sign-in, reset and delete through the real server actions and the /auth/confirm handler. One intermediate run was 36 of 37: a wrong assertion of mine in a new test, corrected.
- After the last run, no test account, row, counter or Mailpit message of mine remained.

## Not verified
- Nothing ran inside a real Next server, because I may not run next build or next dev. The actions and route handlers ran with next/headers and after() replaced by a cookie jar, a Headers object and a task list. getActor, requireActor, requireVerifiedActor and requireAdmin were never executed.
- src/proxy.ts imports modules that start with server-only (env, service and my own). docs/notes/NEXT_CONVENTIONS.md lines 122 and 136 say not to. Evidence that it works: the dev server someone else runs in this tree compiled src/proxy.ts with those modules (.next/dev/server/middleware.js; no error in its log). No production build was made.
- Resend was only exercised with a stubbed fetch. The soft-delete fallback of deleteAccount never triggered locally. Production auth settings (password policy, token signing, the auth server's own rate limits) are untested.

## Left out or worth knowing
- The proxy makes no authorization redirects, as briefed. NEXT_CONVENTIONS line 1499 says page-level redirects answer 200 while streaming and recommends redirecting in the proxy. That needs a decision.
- Signing up again on an unconfirmed address replaces its password with an unknown one; the owner chooses a password after confirming. Remaining risk: someone confirms a first confirmation email they did not ask for.
- A link scanner that sends GET can use up a one-time link; HEAD is safe.
- Limits other than sign-up per IP and API requests per minute are constants in AUTH_LIMITS; the policy has no fields for them.
- There is no "password changed" notice email and no change-email flow.
- Beyond the brief: FormState.code, deleteAccountAction, confirmLink, resetUnverifiedReferral, and updatePassword accepting currentPassword. getActor asks the auth server on every request (one round trip).
- The ADMIN_EMAILS grant is safe only while the shared auth project requires email confirmation.
- The first X-Forwarded-For hop is trusted as the visitor address; the hosting platform must overwrite that header.
- The integration file makes about 14 password sign-ins per run; the local auth server allows 30 per five minutes for the whole machine.

## Changes needed in files I do not own
None is required. My redirects expect these pages from their owners: /login (reads notice and next), /signup, /forgot-password, /reset-password, /welcome, /today, /email/preferences (reads token, and notice=invalid_link). Optional database changes: intel.take_rate_limit lets a negative cost take a new window below zero (I guard against it in code), and an atomic intel.bump_referral_visit(p_code) would replace my compare-and-swap counter.
