SETTINGS AND REFERRALS: BUILD REPORT

FILES WRITTEN
- src/app/(app)/settings/: layout.tsx, page.tsx (profile), notifications/page.tsx, security/page.tsx, delete-account/page.tsx, developer-keys/page.tsx, usage/page.tsx, actions.ts ("use server"), focus.ts (server-only)
- src/app/(app)/referrals/page.tsx
- src/components/settings/: copy.ts, types.ts (pure), SettingsNav, Section, ProfileForm, AllowanceList, KeyReveal, KeyCreateForm, ExtensionKeyPanel, RevokeKeyButton, KeyList, InviteLink (.tsx)
- tests/e2e/settings.spec.ts
- this report

EXPORTS
- actions.ts: saveProfileAction(prev: FormState, fd: FormData): Promise<FormState>; createApiKeyAction(prev: CreateKeyState, fd): Promise<CreateKeyState>; createExtensionKeyAction(prev: CreateKeyState, fd): Promise<CreateKeyState>; revokeApiKeyAction(prev: RevokeKeyState, fd): Promise<RevokeKeyState>. Each resolves the Actor itself; failures logged by code only.
- focus.ts: saveFocusSummary(actor: Actor, summary: string | null): Promise<void> (session actors only; reads via actor.db, writes via svc() filtered by actor.userId; keeps the other focus fields).
- copy.ts: KEY_SCOPES, KeyScope, EXTENSION_SCOPES, EXTENSION_KEY_NAME, KEY_NAME_MAX, SCOPE_COPY, isKeyScope(v): v is KeyScope, scopesFrom(values: readonly unknown[]): KeyScope[], scopeList(scopes): string, keyStatus({revokedAt, expiresAt}, now: Date), ALLOWANCE_COPY, usedShare(used, limit): number | null, FOCUS_SUMMARY_MAX, focusSummaryOf(focus: unknown): string, cleanFocusSummary(raw: unknown): FocusInput, withFocusSummary(existing: unknown, summary: string | null), focusChange({previousDescription, nextDescription, previousSummary, submittedSummary}), TimeZoneGroup, timeZoneLabel(zone): string, groupTimeZones(available, current): TimeZoneGroup[].
- types.ts: KeyView, CreateKeyState, IDLE_CREATE_KEY, RevokeKeyState, IDLE_REVOKE_KEY.
- Components: SettingsNav({className}), SETTINGS_NAV; SettingsSection, SettingsSkeleton, SettingsLoadProblem; ProfileForm({initial, email, zones}); AllowanceList({allowances, notes}); KeyReveal({keyValue, name, scopes, onDone, children}); KeyCreateForm({disabled}); ExtensionKeyPanel({disabled, hasExtensionKey}); RevokeKeyButton({keyId, name, forExtension}); KeyList({keys}) + ListedKey; InviteLink({link}).

WHAT IT DOES
Profile (name, what you create and for whom, focus summary, time zone with "use this device's time zone"); Notifications (reuses EmailPreferencesForm); Security (change password with current password, or the emailed-link mode; sign out; link to delete); Delete account on its own page (accountDeletionPlan details plus shared links, invite link and library consequences, password check via DeleteAccountForm); Developer keys (extension shortcut with read/research/write and connect steps, create form with label and scopes, key shown once with copy, list with prefix, scopes, created, last used, revoke with confirmation, revoked/expired keys folded away, 10-key limit and unconfirmed-email notices); Usage (all six allowances, invite bonus note); Invite friends (link with copy, visits, sign-ups, confirmed, extra research and the cap, how it works, people who joined with date and status only, "Show older" paging).

CHECKS RUN (real results)
- npx tsc --noEmit: exit 0, no output.
- npx eslint src/app/(app)/settings src/app/(app)/referrals src/components/settings tests/e2e/settings.spec.ts: exit 0, no output.
- npx playwright test tests/e2e/settings.spec.ts: run A 22 passed (2.3m), run B 22 passed (2.0m) (11 tests x desktop and Pixel 7). Earlier runs failed on shared local limits and one dev-server connection reset; the spec now handles both (see below).
- curl, signed out: all 7 routes 200 (streamed redirect to /login).
- Playwright screenshots of all 7 pages at 375 and 1440, light and dark, plus key reveal and revoke dialog: read; no console errors. Fixed from them: mobile copy fields collapsing, full-width "Change password", nav not showing the current tab on phones.
- psql after the runs: 0 leftover test users, email_log rows, orphan profiles, keys or referral visits.

NOT VERIFIED / LEFT OUT
- No unit tests for the pure helpers in copy.ts (no unit-test path in my files); covered only through e2e.
- Not exercised: the 10-active-keys and unconfirmed-email notices, expired keys (no UI creates them), "Show older" with more than 25 referrals, the admin "no daily limits" notice, the emailed-link password mode, behaviour without JavaScript.
- Time zone is stored but nothing reads it yet (hint says times are shown in UTC). Profile theme and X handle are not on the page (not in the brief).

CHANGES NEEDED IN FILES I DO NOT OWN
1. src/lib/auth/profile.ts: profilePatchSchema cannot change focus. Add focus_summary (trimmed, at most 800, empty means remove) merged into focus.summary; then settings/focus.ts can go.
2. src/lib/auth/flows.ts: checkCurrentPassword takes pwcheck:user:<id> before the app-wide 5-a-minute budget and does not give it back on "busy", so retrying busy answers locks password checks for 15 minutes; signIn likewise keeps the per-IP unit on busy. Take the app-wide budget first, or give the units back.
3. Same file, admitAccount: an account's first sign-in without a profile counts against signupsPerIpPerHour (5). Locally every engineer shares IP "unknown", so e2e suites that create accounts collide; my spec creates the profile row first. Other spec authors need the same.
4. src/components/auth/PasswordForm.tsx: in "change" mode the button stretches across the form; add self-start there. I work around it with a wrapper class in security/page.tsx.
5. src/app/(app)/layout.tsx / AppGate: on every signed-out request to an (app) route (also /today, /welcome) the dev log prints "Could not validate `instant` ... NEXT_REDIRECT".
6. Referrals layer (src/lib/referrals/stats.ts, under review): usable as is. getReferralStats throws ResearchError("not_found") with customer wording when the profile is missing; the page calls ensureProfile and retries once. A typed result, or the function creating the profile, would be cleaner. ReferralItem has no id, so list keys use date plus index. The link uses NEXT_PUBLIC_SITE_URL (localhost locally).
7. src/lib/limits/usage.ts: the usage page works out the invite bonus as research limit minus policy researchPerDay. Putting the bonus on the Allowance would be cleaner.

ASSUMPTIONS
- /developers#extension exists (public-site page has id "extension"); the extension and developer docs point to /settings/developer-keys, which matches.
- Revoked keys come back from listApiKeys and are shown folded away. createApiKey enforces the limits and scopes; the UI only reflects them.
- Test cleanup removes only this run's rows: its accounts (cascade), their rate_limits buckets, audit_log and email_log rows, and its referral_visits code.
