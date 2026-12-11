import "server-only";
import { randomBytes } from "node:crypto";
import { createClient, isAuthError, type User } from "@supabase/supabase-js";
import { z } from "zod";
import { sendEmail, type SendEmailInput, type SendEmailResult } from "@/lib/email/send";
import { accountDeleted, alreadyRegistered, confirmEmail, resetPassword, welcome, type EmailContent } from "@/lib/email/templates";
import { env } from "@/lib/env";
import { describeError } from "@/lib/errors";
import { audit, logEvent } from "@/lib/events";
import { AUTH_LIMITS, buckets, takeLimit, type AuthLimits, type LimitResult } from "@/lib/limits/rate";
import { attachReferral, markReferralVerified, resetUnverifiedReferral } from "@/lib/referrals/record";
import { getPolicy } from "@/lib/settings/store";
import type { Database } from "@/lib/supabase/database.types";
import { userClient } from "@/lib/supabase/server";
import { DbError, svc, unwrapRows, type Db } from "@/lib/supabase/service";
import { actorFromUser } from "./actor";
import { passwordProblem } from "./form-state";
import { ensureProfileForAccount, type Profile } from "./profile";
import { DEFAULT_SIGNED_IN_PATH, LOGIN_PATH, RESET_PASSWORD_PATH, WELCOME_PATH, loginPath, safeNextPath } from "./redirects";

/**
 * The account flows: sign up, confirm, sign in and out, password recovery, account deletion.
 *
 * Plain async functions: they take the form values and what is known about the request, and return
 * `{ ok: true, ... }` or `{ ok: false, code, message }`. They never redirect and never throw; the
 * server actions in `src/app/(auth)/actions.ts` and the `/auth/confirm` route decide what the
 * browser does next.
 *
 * Supabase Auth holds the accounts, and the project is shared with the previous application, so
 * nothing here changes auth settings or templates. This application sends its own emails and only
 * asks Supabase for one-time links (`auth.admin.generateLink`).
 *
 * Two rules shape most of the code below:
 * - Sign-up, forgot-password and resend answer in exactly the same way, and take about the same
 *   time, whether or not the address has an account. What differs is only the email that is sent.
 * - A password typed by someone who has not proved they own the address never becomes the password
 *   of an account that another person may confirm later.
 */

// ---------------------------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------------------------

/** What the caller knows about the request. Never trusted for identity. */
export type RequestMeta = {
  /** The visitor's address, from `clientIp(headers)`. */
  ip: string;
  userAgent?: string | null;
  /** The referral code remembered in the "li_ref" cookie, if any. */
  referralCode?: string | null;
};

export type FlowFailureCode =
  | "invalid"
  | "rate_limited"
  | "signups_closed"
  | "invalid_credentials"
  | "email_not_confirmed"
  | "not_signed_in"
  | "recovery_required"
  | "wrong_password"
  | "unavailable";

export type FlowFailure = {
  ok: false;
  code: FlowFailureCode;
  /** Plain English, safe to show to the customer. */
  message: string;
  fieldErrors?: Record<string, string>;
  retryAfterSeconds?: number;
};

export type MessageResult = { ok: true; message: string } | FlowFailure;
export type SignedIn = { userId: string; redirectTo: string; isNewAccount: boolean };
export type SignInResult = ({ ok: true } & SignedIn) | FlowFailure;
export type RedirectResult = { ok: true; redirectTo: string } | FlowFailure;

export const CONFIRM_LINK_TYPES = ["signup", "magiclink", "email", "recovery", "email_change"] as const;
export type ConfirmLinkType = (typeof CONFIRM_LINK_TYPES)[number];

export type ConfirmLinkResult =
  | { ok: true; redirectTo: string; userId: string; type: ConfirmLinkType }
  | { ok: false; redirectTo: string; code: "invalid" | "rate_limited" | "expired" | "unavailable" };

/** Everything a flow reaches outside itself that a test may want to replace. */
export type FlowDeps = {
  /** The cookie-bound client of this request: it acts as the customer and stores the session. */
  sessionClient: () => Promise<Db>;
  /** A throwaway client that stores nothing, used only to check a password that was typed again. */
  passwordClient: () => Db;
  sendEmail: (input: SendEmailInput) => Promise<SendEmailResult>;
  /**
   * Runs work whose duration must not show in the response (sending email). Server actions pass
   * Next's `after()`. The default runs it straight away and waits for it.
   */
  defer: (task: () => Promise<void>) => void | Promise<void>;
  limits: AuthLimits;
  /** Shortest time the flows that must not reveal whether an account exists may take. */
  minDurationMs: { signUp: number; other: number };
};

function inMemoryClient(): Db {
  return createClient<Database, "intel">(env.supabaseUrl(), env.supabaseAnonKey(), {
    db: { schema: "intel" },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}

function resolveDeps(deps: Partial<FlowDeps>): FlowDeps {
  return {
    sessionClient: deps.sessionClient ?? userClient,
    passwordClient: deps.passwordClient ?? inMemoryClient,
    sendEmail: deps.sendEmail ?? sendEmail,
    defer:
      deps.defer ??
      (async (task) => {
        await task();
      }),
    limits: deps.limits ?? AUTH_LIMITS,
    minDurationMs: deps.minDurationMs ?? { signUp: 1500, other: 700 },
  };
}

// ---------------------------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------------------------

const emailField = z
  .string({ error: "Enter your email address." })
  .trim()
  .toLowerCase()
  .min(1, "Enter your email address.")
  .max(254, "That email address is too long.")
  .pipe(z.email({ error: "Enter a valid email address." }));

/** A password being chosen: the rule lives in `form-state.ts` so the forms can show the same hints. */
const newPasswordField = z.string({ error: "Choose a password." }).superRefine((value, ctx) => {
  const problem = passwordProblem(value);
  if (problem) ctx.addIssue({ code: "custom", message: problem });
});

const typedPasswordField = z.string({ error: "Enter your password." }).min(1, "Enter your password.").max(1000, "That password is too long.");

export const signUpSchema = z.object({ email: emailField, password: newPasswordField }).superRefine((value, ctx) => {
  // Only the "do not use your email address" rule can still fail here.
  const problem = passwordProblem(value.password, value.email);
  if (problem) ctx.addIssue({ code: "custom", path: ["password"], message: problem });
});

export const signInSchema = z.object({ email: emailField, password: typedPasswordField, next: z.unknown().optional() });
export const emailOnlySchema = z.object({ email: emailField });
export const newPasswordSchema = z.object({ password: newPasswordField, currentPassword: typedPasswordField.optional() });
export const deleteAccountSchema = z.object({
  password: z.string({ error: "Enter your password to confirm." }).min(1, "Enter your password to confirm.").max(1000, "That password is too long."),
});

/** The first problem of each field, keyed by field name ("form" for anything else). */
export function fieldErrorsOf(error: z.ZodError): Record<string, string> {
  const fieldErrors: Record<string, string> = {};
  for (const issue of error.issues) {
    const field = typeof issue.path[0] === "string" ? issue.path[0] : "form";
    if (!(field in fieldErrors)) fieldErrors[field] = issue.message;
  }
  return fieldErrors;
}

function invalid(fieldErrors: Record<string, string>): FlowFailure {
  return { ok: false, code: "invalid", message: "Please check the highlighted fields.", fieldErrors };
}

function readInput<S extends z.ZodType>(schema: S, input: unknown): { ok: true; data: z.output<S> } | { ok: false; failure: FlowFailure } {
  const parsed = schema.safeParse(input);
  if (parsed.success) return { ok: true, data: parsed.data };
  return { ok: false, failure: invalid(fieldErrorsOf(parsed.error)) };
}

// ---------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------

const DAY_MS = 86_400_000;
/** How long after following an email link a customer may still choose a new password with it. */
const LINK_PROOF_SECONDS = 3600;
/** Marks an account whose password nobody knows: its owner chooses one right after confirming. */
const CHOOSE_PASSWORD_FLAG = "li_choose_password";
/** Sign-in methods that prove the customer opened a link we emailed to them. */
const LINK_METHODS = new Set(["otp", "recovery", "magiclink", "invite", "email/signup"]);

const SIGN_UP_DONE = "Check your email. We have sent a link to finish setting up your account.";
const RESET_REQUESTED = "If that address has an account, we have sent a link to choose a new password.";
const RESEND_DONE = "If that address is waiting to be confirmed, we have sent the email again.";
const WRONG_CREDENTIALS = "Email or password is incorrect.";
const TRY_AGAIN = "Something went wrong on our side. Please try again in a moment.";
const LINK_NEEDED = "That link has expired. Ask for a new password link and try again.";

function fail(code: FlowFailureCode, message: string): FlowFailure {
  return { ok: false, code, message };
}

function waitText(seconds: number): string {
  if (seconds < 90) return "a minute";
  const minutes = Math.ceil(seconds / 60);
  return minutes < 90 ? `${minutes} minutes` : `${Math.ceil(minutes / 60)} hours`;
}

function rateLimited(limit: LimitResult): FlowFailure {
  return {
    ok: false,
    code: "rate_limited",
    message: `Too many attempts. Please try again in ${waitText(limit.retryAfterSeconds)}.`,
    retryAfterSeconds: limit.retryAfterSeconds,
  };
}

type AuthFailure = { name: string; code?: string | undefined; status?: number | undefined };

/** What may be logged about an auth error. Never its message: that can contain the email address. */
function authErrorLabel(error: AuthFailure | null | undefined): string {
  if (!error) return "no details";
  return `${error.name}/${error.code ?? "no_code"}/${error.status ?? "no_status"}`;
}

/** The auth service itself is failing or refusing us, as opposed to refusing this request. */
function isOutage(error: AuthFailure): boolean {
  const status = error.status ?? 0;
  return status === 0 || status >= 500;
}

function safeErrorText(err: unknown): string {
  if (isAuthError(err)) return authErrorLabel(err);
  return describeError(err).slice(0, 300);
}

async function unavailable(step: string, err: unknown): Promise<FlowFailure> {
  await logEvent("error", "auth", `Account step failed: ${step}`, { error: safeErrorText(err) }, "auth_step_failed");
  return fail("unavailable", TRY_AGAIN);
}

async function settle(startedAt: number, minimumMs: number): Promise<void> {
  const remaining = minimumMs - (Date.now() - startedAt);
  if (remaining > 0) await new Promise<void>((resolve) => setTimeout(resolve, remaining));
}

/** A password nobody knows, strong enough for any password policy of the shared auth project. */
function randomPassword(): string {
  return `${randomBytes(36).toString("base64url")}aA1!`;
}

function mustChoosePassword(metadata: unknown): boolean {
  return typeof metadata === "object" && metadata !== null && (metadata as Record<string, unknown>)[CHOOSE_PASSWORD_FLAG] === true;
}

function isDisabled(user: User): boolean {
  if (user.deleted_at) return true;
  const until = user.banned_until ? Date.parse(user.banned_until) : Number.NaN;
  return Number.isFinite(until) && until > Date.now();
}

/** Our own link: Supabase's one-time token, verified by `/auth/confirm` on this site. */
function confirmUrl(tokenHash: string, type: ConfirmLinkType, next: string): string {
  const query = new URLSearchParams({ token_hash: tokenHash, type, next });
  return `${env.siteUrl()}/auth/confirm?${query.toString()}`;
}

type Outgoing = { to: string; userId: string | null; kind: string; content: EmailContent; redactRecipient?: boolean };

async function sendLater(d: FlowDeps, mail: Outgoing): Promise<void> {
  await d.defer(async () => {
    await d.sendEmail({
      to: mail.to,
      subject: mail.content.subject,
      html: mail.content.html,
      text: mail.content.text,
      kind: mail.kind,
      userId: mail.userId,
      essential: true,
      redactRecipient: mail.redactRecipient,
    });
  });
}

/** Seconds since the customer last opened an emailed link in this session, or null when they never did. */
function linkProofAgeSeconds(amr: unknown): number | null {
  if (!Array.isArray(amr)) return null;
  let newest: number | null = null;
  for (const entry of amr) {
    if (typeof entry !== "object" || entry === null) continue;
    const { method, timestamp } = entry as { method?: unknown; timestamp?: unknown };
    if (typeof method !== "string" || !LINK_METHODS.has(method) || typeof timestamp !== "number") continue;
    if (newest === null || timestamp > newest) newest = timestamp;
  }
  return newest === null ? null : Math.floor(Date.now() / 1000) - newest;
}

/** Accounts that existed before this application get no welcome email and no first-run tour. */
function isLegacyAccount(profile: Profile, accountCreatedAt: string): boolean {
  return Date.parse(profile.created_at) - Date.parse(accountCreatedAt) > DAY_MS;
}

function landingPath(profile: Profile, accountCreatedAt: string): { isNewAccount: boolean; path: string } {
  const isNewAccount = !isLegacyAccount(profile, accountCreatedAt) && profile.onboarding_status === "pending";
  return { isNewAccount, path: isNewAccount ? WELCOME_PATH : DEFAULT_SIGNED_IN_PATH };
}

// ---------------------------------------------------------------------------------------------
// After any successful sign-in
// ---------------------------------------------------------------------------------------------

async function sendWelcomeOnce(d: FlowDeps, userId: string, email: string, profile: Profile): Promise<void> {
  // Claim first, send second: two sign-ins at the same moment cannot both send it.
  const claimed = unwrapRows(
    await svc().from("profiles").update({ welcome_email_sent_at: new Date().toISOString() }).eq("user_id", userId).is("welcome_email_sent_at", null).select("user_id"),
    "claim welcome email",
  );
  if (claimed.length === 0) return;
  const site = env.siteUrl();
  await sendLater(d, {
    to: email,
    userId,
    kind: "welcome",
    content: welcome({ name: profile.display_name, todayUrl: `${site}${DEFAULT_SIGNED_IN_PATH}`, researchUrl: `${site}/research` }),
  });
}

/**
 * Bookkeeping after the auth server has signed someone in: operator role for listed addresses,
 * profile and email preferences, referral, welcome email, and where to send the browser.
 * None of it may undo the sign-in, so failures are recorded and the customer carries on.
 */
async function completeSignIn(db: Db, user: User, next: unknown, d: FlowDeps): Promise<SignedIn> {
  let isNewAccount = false;
  let fallback = DEFAULT_SIGNED_IN_PATH;
  try {
    const actor = await actorFromUser(db, user);
    const profile = await ensureProfileForAccount(user.id);
    const landing = landingPath(profile, user.created_at);
    isNewAccount = landing.isNewAccount;
    fallback = landing.path;
    if (actor.emailVerified) {
      if (profile.referred_by) await markReferralVerified(user.id);
      if (actor.email && !profile.welcome_email_sent_at && !isLegacyAccount(profile, user.created_at)) {
        await sendWelcomeOnce(d, user.id, actor.email, profile);
      }
    }
  } catch (err) {
    await logEvent("error", "auth", "A sign-in finished without its follow-up steps", { error: safeErrorText(err) }, "signin_followup_failed");
  }
  return { userId: user.id, isNewAccount, redirectTo: safeNextPath(next, fallback) };
}

// ---------------------------------------------------------------------------------------------
// Sign up
// ---------------------------------------------------------------------------------------------

/** The address already has an account. Only its mailbox learns that. */
async function signUpForKnownAddress(email: string, meta: RequestMeta, d: FlowDeps): Promise<void> {
  const admin = svc().auth.admin;
  // The auth admin API has no "find by email"; a recovery link for the address returns the account.
  const probe = await admin.generateLink({ type: "recovery", email });
  if (probe.error || !probe.data.user) {
    if (probe.error && isOutage(probe.error)) throw new Error(`could not look up an existing account (${authErrorLabel(probe.error)})`);
    // Registered in a way we cannot email a link for (for example single sign-on only): send nothing.
    return;
  }
  const existing = probe.data.user;
  if (isDisabled(existing)) return;

  if (existing.email_confirmed_at) {
    const resetUrl = confirmUrl(probe.data.properties.hashed_token, "recovery", RESET_PASSWORD_PATH);
    await sendLater(d, {
      to: email,
      userId: existing.id,
      kind: "already_registered",
      content: alreadyRegistered({ loginUrl: `${env.siteUrl()}${LOGIN_PATH}`, resetUrl }),
    });
    return;
  }

  // Signed up before but never confirmed. We cannot know whether that was the same person, so
  // neither password is kept: the account gets one nobody knows, and whoever opens the email
  // (the owner of the address) chooses the real one. Order matters: changing the password
  // cancels links made earlier, so the link is made last.
  const scrambled = await admin.updateUserById(existing.id, { password: randomPassword(), app_metadata: { [CHOOSE_PASSWORD_FLAG]: true } });
  if (scrambled.error) throw new Error(`could not prepare an unconfirmed account (${authErrorLabel(scrambled.error)})`);
  await resetUnverifiedReferral(existing.id);
  await attachReferral(existing.id, meta.referralCode);
  const link = await admin.generateLink({ type: "signup", email, password: randomPassword() });
  if (link.error || !link.data.properties) throw new Error(`could not create a confirmation link (${authErrorLabel(link.error)})`);
  await sendLater(d, {
    to: email,
    userId: existing.id,
    kind: "confirm_email",
    content: confirmEmail({ url: confirmUrl(link.data.properties.hashed_token, "signup", RESET_PASSWORD_PATH), choosePassword: true }),
  });
}

/** Returns a failure that does not depend on whether the address is known, or null when the email is on its way. */
async function beginSignUp(email: string, password: string, meta: RequestMeta, d: FlowDeps): Promise<FlowFailure | null> {
  const admin = svc().auth.admin;
  let choosePassword = false;
  let created = await admin.createUser({ email, password });
  if (created.error?.code === "weak_password") {
    // The auth service wants a stronger password than our own rule (it only says so for an address
    // without an account, so repeating it here would reveal that). The account is created with a
    // password nobody knows, and its owner chooses a real one after confirming.
    choosePassword = true;
    created = await admin.createUser({ email, password: randomPassword(), app_metadata: { [CHOOSE_PASSWORD_FLAG]: true } });
  }

  if (!created.error && created.data.user) {
    const user = created.data.user;
    // The profile is created now, so that a slow confirmation is never mistaken for an old account.
    try {
      await ensureProfileForAccount(user.id);
    } catch (err) {
      await logEvent("warn", "auth", "A new account has no profile yet", { error: safeErrorText(err) }, "profile_create_failed");
    }
    const referred = await attachReferral(user.id, meta.referralCode);
    const link = await admin.generateLink({ type: "signup", email, password: choosePassword ? randomPassword() : password });
    if (link.error || !link.data.properties) throw new Error(`could not create a confirmation link (${authErrorLabel(link.error)})`);
    const next = choosePassword ? RESET_PASSWORD_PATH : WELCOME_PATH;
    await sendLater(d, {
      to: email,
      userId: user.id,
      kind: "confirm_email",
      content: confirmEmail({ url: confirmUrl(link.data.properties.hashed_token, "signup", next), choosePassword }),
    });
    await audit(user.id, "account.signup", user.id, { referred });
    return null;
  }

  const code = created.error?.code ?? "";
  if (code === "email_exists" || code === "user_already_exists") {
    await signUpForKnownAddress(email, meta, d);
    return null;
  }
  if (code === "validation_failed" || code === "email_address_invalid" || code === "email_address_not_authorized") {
    return invalid({ email: "Enter a valid email address." });
  }
  throw new Error(`could not create an account (${authErrorLabel(created.error)})`);
}

/**
 * Start a new account. The answer is the same whether or not the address is already registered:
 * a new address gets a confirmation link, a confirmed account gets a "you already have an
 * account" email, an unconfirmed one gets a fresh confirmation link.
 */
export async function signUp(input: unknown, meta: RequestMeta, deps: Partial<FlowDeps> = {}): Promise<MessageResult> {
  const d = resolveDeps(deps);
  const parsed = readInput(signUpSchema, input);
  if (!parsed.ok) return parsed.failure;
  const { email, password } = parsed.data;

  try {
    const policy = await getPolicy();
    if (!policy.usage.signupsOpen) return fail("signups_closed", "New sign-ups are paused at the moment. Please check back soon.");
    const perIp = await takeLimit(buckets.signUpIp(meta.ip), { limit: policy.usage.signupsPerIpPerHour, windowSeconds: 3600 });
    if (!perIp.allowed) return rateLimited(perIp);
    const perEmail = await takeLimit(buckets.signUpEmail(email), d.limits.signUpPerEmail);
    if (!perEmail.allowed) return rateLimited(perEmail);
  } catch (err) {
    return unavailable("sign-up checks", err);
  }

  const startedAt = Date.now();
  try {
    const failure = await beginSignUp(email, password, meta, d);
    return failure ?? { ok: true, message: SIGN_UP_DONE };
  } catch (err) {
    return await unavailable("sign-up", err);
  } finally {
    await settle(startedAt, d.minDurationMs.signUp);
  }
}

// ---------------------------------------------------------------------------------------------
// Sign in and out
// ---------------------------------------------------------------------------------------------

/** Give back the attempt that was counted for this address: only wrong guesses count against it. */
async function forgiveAttempt(email: string, counted: LimitResult, d: FlowDeps): Promise<void> {
  try {
    const bucket = buckets.signInEmail(email);
    const back = await takeLimit(bucket, { ...d.limits.signInPerEmail, cost: -1 });
    // The attempt was counted in a window that has ended since, so there was nothing to give back
    // in this one: undo, or the address would start the new window with an attempt to spare.
    if (back.resetAt.getTime() !== counted.resetAt.getTime()) await takeLimit(bucket, { ...d.limits.signInPerEmail, cost: 1 });
  } catch {
    // The counter resets by itself.
  }
}

/**
 * Sign in with email and password on the cookie-bound client. A wrong password, an unknown
 * address and a blocked account all give the same answer.
 */
export async function signIn(input: unknown, meta: RequestMeta, deps: Partial<FlowDeps> = {}): Promise<SignInResult> {
  const d = resolveDeps(deps);
  const parsed = readInput(signInSchema, input);
  if (!parsed.ok) return parsed.failure;
  const { email, password, next } = parsed.data;

  try {
    const perIp = await takeLimit(buckets.signInIp(meta.ip), d.limits.signInPerIp);
    if (!perIp.allowed) return rateLimited(perIp);
    const perEmail = await takeLimit(buckets.signInEmail(email), d.limits.signInPerEmail);
    if (!perEmail.allowed) return rateLimited(perEmail);

    const startedAt = Date.now();
    const db = await d.sessionClient();
    const { data, error } = await db.auth.signInWithPassword({ email, password });
    if (error || !data.user || !data.session) {
      await settle(startedAt, d.minDurationMs.other);
      if (!error) return fail("unavailable", TRY_AGAIN);
      if (error.code === "email_not_confirmed") {
        // Only reached with the right password: it tells a stranger nothing, and it was not a wrong guess.
        await forgiveAttempt(email, perEmail, d);
        return fail("email_not_confirmed", "Please confirm your email address first. We can send the confirmation email again.");
      }
      if (error.status === 429) return fail("rate_limited", "Too many attempts. Please wait a few minutes and try again.");
      if (isOutage(error)) return await unavailable("sign-in", error);
      return fail("invalid_credentials", WRONG_CREDENTIALS);
    }

    // Only failed attempts count against the address. The per-visitor count is never given back.
    await forgiveAttempt(email, perEmail, d);
    const signedIn = await completeSignIn(db, data.user, next, d);
    return { ok: true, ...signedIn };
  } catch (err) {
    return unavailable("sign-in", err);
  }
}

/** Sign this browser out. Other devices stay signed in. */
export async function signOut(deps: Partial<FlowDeps> = {}): Promise<{ ok: true } | FlowFailure> {
  const d = resolveDeps(deps);
  try {
    const db = await d.sessionClient();
    const { error } = await db.auth.signOut({ scope: "local" });
    if (error) return fail("unavailable", "We could not reach the sign-in service, but this browser has been signed out.");
    return { ok: true };
  } catch (err) {
    return unavailable("sign-out", err);
  }
}

// ---------------------------------------------------------------------------------------------
// Email links
// ---------------------------------------------------------------------------------------------

const TOKEN_HASH = /^[A-Za-z0-9_-]{16,256}$/;

function isConfirmLinkType(value: unknown): value is ConfirmLinkType {
  return typeof value === "string" && (CONFIRM_LINK_TYPES as readonly string[]).includes(value);
}

/**
 * What `/auth/confirm` does: check the one-time token from an emailed link on the cookie-bound
 * client (which signs the customer in) and decide where the browser goes. A password link, and an
 * account whose password nobody knows, always go to "choose a password".
 */
export async function confirmLink(
  input: { tokenHash: unknown; type: unknown; next?: unknown },
  meta: RequestMeta,
  deps: Partial<FlowDeps> = {},
): Promise<ConfirmLinkResult> {
  const d = resolveDeps(deps);
  const expired = loginPath({ notice: "link_expired" });
  const { tokenHash, type } = input;
  if (typeof tokenHash !== "string" || !TOKEN_HASH.test(tokenHash) || !isConfirmLinkType(type)) {
    return { ok: false, code: "invalid", redirectTo: expired };
  }

  try {
    const perIp = await takeLimit(buckets.confirmIp(meta.ip), d.limits.confirmPerIp);
    if (!perIp.allowed) return { ok: false, code: "rate_limited", redirectTo: expired };

    const db = await d.sessionClient();
    const { data, error } = await db.auth.verifyOtp({ token_hash: tokenHash, type });
    if (error || !data.user || !data.session) {
      if (error && isOutage(error)) await logEvent("error", "auth", "Account step failed: confirm link", { error: authErrorLabel(error) }, "auth_step_failed");
      return { ok: false, code: error && isOutage(error) ? "unavailable" : "expired", redirectTo: expired };
    }

    const signedIn = await completeSignIn(db, data.user, input.next, d);
    const choosePassword = type === "recovery" || mustChoosePassword(data.user.app_metadata);
    return { ok: true, type, userId: signedIn.userId, redirectTo: choosePassword ? RESET_PASSWORD_PATH : signedIn.redirectTo };
  } catch (err) {
    await logEvent("error", "auth", "Account step failed: confirm link", { error: safeErrorText(err) }, "auth_step_failed");
    return { ok: false, code: "unavailable", redirectTo: expired };
  }
}

/**
 * Email a link to choose a new password. The answer is the same whether or not the address has
 * an account; without one, nothing is sent.
 */
export async function requestPasswordReset(input: unknown, meta: RequestMeta, deps: Partial<FlowDeps> = {}): Promise<MessageResult> {
  const d = resolveDeps(deps);
  const parsed = readInput(emailOnlySchema, input);
  if (!parsed.ok) return parsed.failure;
  const { email } = parsed.data;

  try {
    const perIp = await takeLimit(buckets.forgotIp(meta.ip), d.limits.forgotPerIp);
    if (!perIp.allowed) return rateLimited(perIp);
    const perEmail = await takeLimit(buckets.forgotEmail(email), d.limits.forgotPerEmail);
    if (!perEmail.allowed) return rateLimited(perEmail);
  } catch (err) {
    return unavailable("password reset checks", err);
  }

  const startedAt = Date.now();
  try {
    const link = await svc().auth.admin.generateLink({ type: "recovery", email });
    if (link.error || !link.data.properties) {
      if (link.error && isOutage(link.error)) return await unavailable("password reset", link.error);
      return { ok: true, message: RESET_REQUESTED };
    }
    if (!isDisabled(link.data.user)) {
      await sendLater(d, {
        to: email,
        userId: link.data.user.id,
        kind: "reset_password",
        content: resetPassword({ url: confirmUrl(link.data.properties.hashed_token, "recovery", RESET_PASSWORD_PATH) }),
      });
    }
    return { ok: true, message: RESET_REQUESTED };
  } catch (err) {
    return await unavailable("password reset", err);
  } finally {
    await settle(startedAt, d.minDurationMs.other);
  }
}

/**
 * Send the confirmation email again. The answer is the same for every address: an unconfirmed
 * account gets a fresh link (its password is kept), a confirmed one is told it already exists,
 * an unknown address gets nothing.
 */
export async function resendConfirmation(input: unknown, meta: RequestMeta, deps: Partial<FlowDeps> = {}): Promise<MessageResult> {
  const d = resolveDeps(deps);
  const parsed = readInput(emailOnlySchema, input);
  if (!parsed.ok) return parsed.failure;
  const { email } = parsed.data;

  try {
    const perIp = await takeLimit(buckets.resendIp(meta.ip), d.limits.resendPerIp);
    if (!perIp.allowed) return rateLimited(perIp);
    const perEmail = await takeLimit(buckets.resendEmail(email), d.limits.resendPerEmail);
    if (!perEmail.allowed) return rateLimited(perEmail);
  } catch (err) {
    return unavailable("resend checks", err);
  }

  const startedAt = Date.now();
  try {
    const admin = svc().auth.admin;
    // A sign-up link for an unknown address would create an account, so look the address up first.
    const probe = await admin.generateLink({ type: "recovery", email });
    if (probe.error || !probe.data.properties) {
      if (probe.error && isOutage(probe.error)) return await unavailable("resend", probe.error);
      return { ok: true, message: RESEND_DONE };
    }
    const existing = probe.data.user;
    if (isDisabled(existing)) return { ok: true, message: RESEND_DONE };

    if (existing.email_confirmed_at) {
      const resetUrl = confirmUrl(probe.data.properties.hashed_token, "recovery", RESET_PASSWORD_PATH);
      await sendLater(d, {
        to: email,
        userId: existing.id,
        kind: "already_registered",
        content: alreadyRegistered({ loginUrl: `${env.siteUrl()}${LOGIN_PATH}`, resetUrl }),
      });
      return { ok: true, message: RESEND_DONE };
    }

    // For an account that exists, the password in this call is ignored: the customer keeps theirs.
    const link = await admin.generateLink({ type: "signup", email, password: randomPassword() });
    if (link.error || !link.data.properties) return await unavailable("resend", link.error ?? new Error("no link returned"));
    const choosePassword = mustChoosePassword(existing.app_metadata);
    await sendLater(d, {
      to: email,
      userId: existing.id,
      kind: "confirm_email",
      content: confirmEmail({
        url: confirmUrl(link.data.properties.hashed_token, "signup", choosePassword ? RESET_PASSWORD_PATH : WELCOME_PATH),
        choosePassword,
      }),
    });
    return { ok: true, message: RESEND_DONE };
  } catch (err) {
    return await unavailable("resend", err);
  } finally {
    await settle(startedAt, d.minDurationMs.other);
  }
}

// ---------------------------------------------------------------------------------------------
// Passwords
// ---------------------------------------------------------------------------------------------

type PasswordCheck = "ok" | "wrong" | "rate_limited" | "unavailable";

/** Check a password that the signed-in customer typed again, without touching their session. */
async function checkCurrentPassword(d: FlowDeps, account: { userId: string; email: string }, password: string): Promise<PasswordCheck> {
  const limit = await takeLimit(buckets.passwordCheck(account.userId), d.limits.passwordCheckPerUser);
  if (!limit.allowed) return "rate_limited";
  const client = d.passwordClient();
  const { data, error } = await client.auth.signInWithPassword({ email: account.email, password });
  if (error || !data.user) {
    if (error?.status === 429) return "rate_limited";
    if (error && isOutage(error)) return "unavailable";
    return "wrong";
  }
  const matches = data.user.id === account.userId;
  // The check opened a session of its own; close it again.
  try {
    await client.auth.signOut({ scope: "local" });
  } catch {
    // It expires by itself.
  }
  return matches ? "ok" : "wrong";
}

function passwordCheckFailure(check: Exclude<PasswordCheck, "ok">, field: string): FlowFailure {
  if (check === "rate_limited") return fail("rate_limited", "Too many attempts. Please wait a few minutes and try again.");
  if (check === "unavailable") return fail("unavailable", TRY_AGAIN);
  return {
    ok: false,
    code: "wrong_password",
    message: "That password is not correct.",
    fieldErrors: { [field]: "That password is not correct. If you have never set one, use \"Forgot password\" to choose one first." },
  };
}

function weakPasswordMessage(reasons: unknown): string {
  if (Array.isArray(reasons) && reasons.includes("pwned")) return "That password has appeared in a known data breach. Please choose a different one.";
  return "Please choose a stronger password: make it longer and mix letters, numbers and symbols.";
}

/**
 * Choose a new password. Allowed in a session that was opened from an emailed link within the last
 * hour (password recovery, or confirming the address), or when the current password is given.
 * Every other session of the account is signed out.
 */
export async function updatePassword(input: unknown, meta: RequestMeta, deps: Partial<FlowDeps> = {}): Promise<RedirectResult> {
  const d = resolveDeps(deps);
  void meta;
  try {
    const db = await d.sessionClient();
    // The token is verified (signature and expiry); the auth server checks the session itself below.
    const verified = await db.auth.getClaims();
    const claims = verified.data?.claims;
    if (verified.error || !claims || typeof claims.sub !== "string" || claims.sub === "") return fail("recovery_required", LINK_NEEDED);
    const userId = claims.sub;
    const email = typeof claims.email === "string" && claims.email !== "" ? claims.email : null;

    const parsed = readInput(newPasswordSchema, input);
    if (!parsed.ok) return parsed.failure;
    const { password, currentPassword } = parsed.data;
    const problem = passwordProblem(password, email);
    if (problem) return invalid({ password: problem });

    const age = linkProofAgeSeconds(claims.amr);
    const viaLink = age !== null && age >= -60 && age <= LINK_PROOF_SECONDS;
    if (!viaLink) {
      if (!currentPassword || !email) {
        return fail("recovery_required", "For your security, use the link in a password email to choose a new password. You can ask for one with \"Forgot password\".");
      }
      const check = await checkCurrentPassword(d, { userId, email }, currentPassword);
      if (check !== "ok") return passwordCheckFailure(check, "currentPassword");
    }

    const limit = await takeLimit(buckets.passwordUpdate(userId), d.limits.passwordUpdatePerUser);
    if (!limit.allowed) return rateLimited(limit);

    const updated = await db.auth.updateUser({ password });
    if (updated.error || !updated.data.user) {
      const error = updated.error;
      if (error?.code === "same_password") return invalid({ password: "Choose a password that is different from your current one." });
      if (error?.code === "weak_password") return invalid({ password: weakPasswordMessage((error as { reasons?: unknown }).reasons) });
      if (error && !isOutage(error) && error.status !== 429) return fail("recovery_required", LINK_NEEDED);
      return await unavailable("password change", error ?? new Error("no account returned"));
    }
    const user = updated.data.user;

    try {
      await db.auth.signOut({ scope: "others" });
    } catch (err) {
      await logEvent("warn", "auth", "Other sessions could not be signed out after a password change", { error: safeErrorText(err) }, "signout_others_failed");
    }
    if (mustChoosePassword(user.app_metadata) || mustChoosePassword(claims.app_metadata)) {
      const cleared = await svc().auth.admin.updateUserById(userId, { app_metadata: { [CHOOSE_PASSWORD_FLAG]: null } });
      if (cleared.error) await logEvent("warn", "auth", "Could not clear the choose-password mark of an account", { error: authErrorLabel(cleared.error) }, "flag_clear_failed");
    }
    await audit(userId, "account.password_change", userId, { via: viaLink ? "email_link" : "current_password" });

    let redirectTo = DEFAULT_SIGNED_IN_PATH;
    try {
      redirectTo = landingPath(await ensureProfileForAccount(userId), user.created_at).path;
    } catch {
      // The default landing page is fine.
    }
    return { ok: true, redirectTo };
  } catch (err) {
    return unavailable("password change", err);
  }
}

// ---------------------------------------------------------------------------------------------
// Account deletion
// ---------------------------------------------------------------------------------------------

type Outcome = { error: { message: string; code?: string } | null };

async function step(what: string, query: PromiseLike<Outcome>): Promise<void> {
  const { error } = await query;
  if (error) throw new DbError(`delete account: ${what}: ${error.message}`, error.code ?? null);
}

/** Research is removed run by run, in batches, children first. */
async function purgeResearch(db: Db, userId: string): Promise<void> {
  for (let round = 0; round < 5000; round += 1) {
    const runs = unwrapRows(await db.from("research_runs").select("id").eq("user_id", userId).limit(100), "delete account: list research");
    if (runs.length === 0) return;
    const ids = runs.map((run) => run.id);
    await step("searches of a run", db.from("run_searches").delete().in("run_id", ids));
    await step("posts of a run", db.from("run_posts").delete().in("run_id", ids));
    await step("creators of a run", db.from("run_creators").delete().in("run_id", ids));
    await step("jobs of a run", db.from("jobs").delete().in("run_id", ids));
    // Shared library rows stay; they only forget which research first produced them.
    await step("findings", db.from("findings").update({ source_run_id: null }).in("source_run_id", ids));
    await step("agent runs", db.from("agent_runs").update({ run_id: null }).in("run_id", ids));
    await step("lens state", db.from("topic_lens_state").update({ last_run_id: null }).in("last_run_id", ids));
    const removed = unwrapRows(await db.from("research_runs").delete().in("id", ids).eq("user_id", userId).select("id"), "delete account: research");
    if (removed.length === 0) throw new DbError("delete account: research could not be removed", null);
  }
  throw new DbError("delete account: too much research to remove in one go", null);
}

/**
 * Remove everything in the `intel` schema that belongs to one customer, in dependency order
 * (explicit deletes; the database's own cascades are only the safety net). Shared library rows
 * (posts, creators, topics, findings, creator reports, the cost ledger) stay, without any link to
 * the customer. Every statement is safe to repeat, so a failed deletion can simply be tried again.
 */
async function purgeCustomerData(userId: string, email: string | null): Promise<void> {
  const db = svc();

  // Access first: API keys stop working and shared links stop resolving before anything else.
  await step("revoke API keys", db.from("api_keys").update({ revoked_at: new Date().toISOString() }).eq("user_id", userId).is("revoked_at", null));
  await step("shares", db.from("shares").delete().eq("user_id", userId));

  await step("saved items", db.from("saved_items").delete().eq("user_id", userId));
  await step("watchlist items", db.from("watchlist_items").delete().eq("user_id", userId));
  await step("watchlists", db.from("watchlists").delete().eq("user_id", userId));
  await step("finding state", db.from("user_finding_state").delete().eq("user_id", userId));
  await step("topics", db.from("user_topics").delete().eq("user_id", userId));
  await step("daily briefs", db.from("daily_briefs").delete().eq("user_id", userId));
  await step("drafts", db.from("content_drafts").delete().eq("user_id", userId));
  await step("messages", db.from("research_messages").delete().eq("user_id", userId));
  await purgeResearch(db, userId);
  await step("research sessions", db.from("research_sessions").delete().eq("user_id", userId));
  await step("jobs", db.from("jobs").delete().eq("user_id", userId));

  // Rows that are not the customer's own, but remember who asked for them.
  await step("ranking entries", db.from("ranking_entries").delete().eq("submitted_by", userId));
  await step("creator reports", db.from("creator_reports").update({ requested_by: null }).eq("requested_by", userId));
  await step("cost ledger", db.from("provider_calls").update({ user_id: null }).eq("user_id", userId));
  await step("removal requests", db.from("removal_requests").update({ resolved_by: null }).eq("resolved_by", userId));
  await step("settings", db.from("settings").update({ updated_by: null }).eq("updated_by", userId));
  await step("roles granted", db.from("user_roles").update({ granted_by: null }).eq("granted_by", userId));

  // The trail of the account's own actions goes; operator actions stay, without the name.
  for (const prefix of ["account.", "api_key.", "profile."]) {
    await step("account history", db.from("audit_log").delete().eq("actor_user_id", userId).like("action", `${prefix}%`));
  }
  await step("account history", db.from("audit_log").delete().eq("actor_user_id", userId).eq("action", "admin.grant"));
  await step("audit actor", db.from("audit_log").update({ actor_user_id: null }).eq("actor_user_id", userId));
  await step("audit target", db.from("audit_log").update({ target: null }).eq("target", userId));

  // Referrals in both directions, and the visit counts of the customer's own link.
  await step("referrals made", db.from("referrals").delete().eq("referrer_user_id", userId));
  await step("referral received", db.from("referrals").delete().eq("referred_user_id", userId));
  await step("referred profiles", db.from("profiles").update({ referred_by: null }).eq("referred_by", userId));
  const own = unwrapRows(await db.from("profiles").select("referral_code").eq("user_id", userId), "delete account: load profile");
  for (const row of own) {
    await step("referral visits", db.from("referral_visits").delete().eq("code", row.referral_code));
  }

  await step("API keys", db.from("api_keys").delete().eq("user_id", userId));
  await step("email history", db.from("email_log").delete().eq("user_id", userId));
  if (email) await step("email history", db.from("email_log").delete().eq("to_email", email));
  await step("email preferences", db.from("email_preferences").delete().eq("user_id", userId));
  await step("role", db.from("user_roles").delete().eq("user_id", userId));
  await step("profile", db.from("profiles").delete().eq("user_id", userId));

  // Counters: usage and password checks are keyed by the account id, sign-in limits by a hash of the address.
  await step("counters", db.from("rate_limits").delete().like("bucket", `%${userId}%`));
  if (email) {
    const keyed = [buckets.signUpEmail(email), buckets.signInEmail(email), buckets.forgotEmail(email), buckets.resendEmail(email)];
    await step("counters", db.from("rate_limits").delete().in("bucket", keyed));
  }
}

/**
 * Delete the signed-in customer's account for good: their data in this application, their API
 * keys, then the account itself. The password must be typed again. Shared library rows stay.
 */
export async function deleteAccount(input: unknown, meta: RequestMeta, deps: Partial<FlowDeps> = {}): Promise<RedirectResult> {
  const d = resolveDeps(deps);
  void meta;
  const parsed = readInput(deleteAccountSchema, input);
  if (!parsed.ok) return parsed.failure;

  try {
    const db = await d.sessionClient();
    // Who is asking comes from the auth server, never from the form.
    const current = await db.auth.getUser();
    const user = current.data.user;
    if (current.error || !user) return fail("not_signed_in", "Please sign in again to delete your account.");
    const email = user.email ?? null;
    if (!email) return fail("wrong_password", "This account has no password yet. Use \"Forgot password\" to choose one, then try again.");

    const check = await checkCurrentPassword(d, { userId: user.id, email }, parsed.data.password);
    if (check !== "ok") return passwordCheckFailure(check, "password");

    await purgeCustomerData(user.id, email);

    const admin = svc().auth.admin;
    const removed = await admin.deleteUser(user.id);
    if (removed.error) {
      // Something outside this application still points at the account (the project is shared).
      // Deactivate it instead: it can no longer sign in, and its email address is released.
      const deactivated = await admin.deleteUser(user.id, true);
      if (deactivated.error) {
        await logEvent(
          "error",
          "auth",
          "An account was emptied but could not be deleted or deactivated",
          { userId: user.id, hard: authErrorLabel(removed.error), soft: authErrorLabel(deactivated.error) },
          "account_delete_failed",
        );
        return fail("unavailable", "We removed your data but could not close the account itself. Please try again in a moment.");
      }
      await logEvent(
        "warn",
        "auth",
        "An account could not be deleted outright and was deactivated instead",
        { userId: user.id, reason: authErrorLabel(removed.error) },
        "account_soft_deleted",
      );
    }

    try {
      await db.auth.signOut({ scope: "local" });
    } catch {
      // The account is gone; the caller clears the cookies as well.
    }
    await sendLater(d, { to: email, userId: null, kind: "account_deleted", content: accountDeleted(), redactRecipient: true });
    await audit(null, "account.delete", null, { via: "self_service", deactivated: Boolean(removed.error) });
    return { ok: true, redirectTo: loginPath({ notice: "account_deleted" }) };
  } catch (err) {
    await logEvent("error", "auth", "Account step failed: delete account", { error: safeErrorText(err) }, "auth_step_failed");
    return fail("unavailable", "We could not finish deleting your account. Please try again in a moment.");
  }
}
