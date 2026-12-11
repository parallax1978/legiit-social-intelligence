import "server-only";
import { randomBytes } from "node:crypto";
import { createClient, isAuthError, type User } from "@supabase/supabase-js";
import { z } from "zod";
import { sendEmail, type SendEmailInput, type SendEmailResult } from "@/lib/email/send";
import {
  accountClosed,
  accountDeleted,
  accountWasClosed,
  alreadyRegistered,
  confirmEmail,
  noAccount,
  reopenAccount,
  resetPassword,
  welcome,
  type EmailContent,
} from "@/lib/email/templates";
import { MissingConfigError, env } from "@/lib/env";
import { describeError } from "@/lib/errors";
import { audit, logEvent } from "@/lib/events";
import { AUTH_LIMITS, accountBucketNames, buckets, takeLimit, type AuthLimits, type LimitResult } from "@/lib/limits/rate";
import { ALLOWANCE_KINDS } from "@/lib/limits/usage";
import { attachReferral, markReferralVerified, resetUnverifiedReferral } from "@/lib/referrals/record";
import { getPolicy } from "@/lib/settings/store";
import type { Database } from "@/lib/supabase/database.types";
import { userClient } from "@/lib/supabase/server";
import { DbError, svc, unwrapRows, type Db } from "@/lib/supabase/service";
import {
  CHOOSE_PASSWORD_FLAG,
  ORIGIN_FLAG,
  ORIGIN_VALUE,
  accountState,
  closeProfile,
  createdByThisProduct,
  findAccountByEmail,
  hasLegacyFootprint,
  mustChoosePassword,
  reopenProfile,
  type AccountLookup,
} from "./accounts";
import { getSessionState, type Actor } from "./actor";
import { passwordProblem } from "./form-state";
import { signEmailLink, verifyEmailLink, type EmailLinkIntent, type EmailLinkType } from "./links";
import { ensureProfileForAccount, setSignUpName, type Profile } from "./profile";
import { DEFAULT_SIGNED_IN_PATH, FORGOT_PASSWORD_PATH, LOGIN_PATH, RESET_PASSWORD_PATH, SIGNUP_PATH, WELCOME_PATH, loginPath, safeNextPath } from "./redirects";

/**
 * The account flows: sign up, confirm, sign in and out, password recovery, account deletion.
 *
 * Plain async functions: they take the form values and what is known about the request, and return
 * `{ ok: true, ... }` or `{ ok: false, code, message }`. They never redirect and never throw; the
 * server actions in `src/app/(auth)/actions.ts` and `src/app/auth/confirm/actions.ts` decide what
 * the browser does next.
 *
 * Supabase Auth holds the accounts, and the project is shared with the previous application, so
 * nothing here changes auth settings or templates. This application sends its own emails, asks
 * Supabase only for one-time tokens (`auth.admin.generateLink`), and signs every link it emails
 * (`./links.ts`).
 *
 * The rules that shape the code (docs/build/reports/accounts-security-review.md):
 * - Nobody types a password before proving the address. Sign-up asks for the email (and an
 *   optional first name) only; every account is created with a password nobody knows and the
 *   choose-a-password mark, and its owner chooses the password right after confirming.
 * - Confirming or resetting happens on a POST (a button), never when a link is merely opened.
 * - Sign-up, forgot-password and resend answer in exactly the same way, and take about the same
 *   time, whether or not the address has an account; only the email that is sent differs, and
 *   looking an address up changes nothing.
 * - Essential emails (confirmation, password, "you already have an account") are sent inside the
 *   request and awaited; when sending fails the customer is told and can try again.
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
  | "busy"
  | "signups_closed"
  | "invalid_credentials"
  | "not_signed_in"
  | "recovery_required"
  | "wrong_password"
  | "account_closed"
  | "email_failed"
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

export type ConfirmLinkFailureCode = "invalid" | "expired" | "busy" | "rate_limited" | "signups_closed" | "account_closed" | "unavailable";
export type ConfirmLinkResult =
  | { ok: true; redirectTo: string; userId: string; intent: EmailLinkIntent }
  | { ok: false; code: ConfirmLinkFailureCode; message: string };

/** Everything a flow reaches outside itself that a test may want to replace. */
export type FlowDeps = {
  /** The cookie-bound client of this request: it acts as the customer and stores the session. */
  sessionClient: () => Promise<Db>;
  /** A throwaway client that stores nothing, used only to check a password that was typed again. */
  passwordClient: () => Db;
  sendEmail: (input: SendEmailInput) => Promise<SendEmailResult>;
  limits: AuthLimits;
  /** Shortest time the flows that must not reveal whether an account exists may take. */
  minDurationMs: { signUp: number; other: number };
  now: () => Date;
  /** App-wide caps on auth-server calls per minute (`env.authBudget()`). */
  authBudget: { passwordSignInsPerMinute: number; linkVerificationsPerMinute: number };
  /** Suffix of the app-wide buckets. Production uses none; tests use their own. */
  globalScope: string;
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
    limits: deps.limits ?? AUTH_LIMITS,
    minDurationMs: deps.minDurationMs ?? { signUp: 1500, other: 700 },
    now: deps.now ?? (() => new Date()),
    authBudget: deps.authBudget ?? env.authBudget(),
    globalScope: deps.globalScope ?? "",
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

/** Letters of any alphabet, with spaces, hyphens, apostrophes and full stops between them. */
const FIRST_NAME = /^[\p{L}\p{M}][\p{L}\p{M} '’.-]*$/u;

const firstNameField = z
  .string()
  .trim()
  .max(40, "Use 40 characters or fewer.")
  .refine((value) => value === "" || FIRST_NAME.test(value), "Use letters, spaces, hyphens or apostrophes only.")
  .transform((value) => (value === "" ? null : value));

/** A password being chosen: the rule lives in `form-state.ts` so the forms can show the same hints. */
const newPasswordField = z.string({ error: "Choose a password." }).superRefine((value, ctx) => {
  const problem = passwordProblem(value);
  if (problem) ctx.addIssue({ code: "custom", message: problem });
});

const typedPasswordField = z.string({ error: "Enter your password." }).min(1, "Enter your password.").max(1000, "That password is too long.");

/** Sign-up asks for the address and, optionally, a first name. Never a password. */
export const signUpSchema = z.object({ email: emailField, firstName: firstNameField.optional() });
export const signInSchema = z.object({ email: emailField, password: typedPasswordField, next: z.unknown().optional() });
export const emailOnlySchema = z.object({ email: emailField });
export const newPasswordSchema = z.object({ password: newPasswordField, currentPassword: typedPasswordField.optional(), next: z.unknown().optional() });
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
// Wording and small helpers
// ---------------------------------------------------------------------------------------------

const DAY_MS = 86_400_000;
/** How long after following an email link a customer may still choose a new password with it. */
const LINK_PROOF_SECONDS = 3600;
/** Sign-in methods that prove the customer opened a link we emailed to them. */
const LINK_METHODS = new Set(["otp", "recovery", "magiclink", "invite", "email/signup"]);

export const CHECK_EMAIL_MESSAGE = "Check your email. We have sent you a message with the next step.";
const WRONG_CREDENTIALS = "Email or password is incorrect.";
const TRY_AGAIN = "Something went wrong on our side. Please try again in a moment.";
const BUSY = "We're busy, please try again in a minute.";
const EMAIL_FAILED = "We could not send the email just now. Please try again in a minute.";
const SIGNUPS_CLOSED = "New sign-ups are paused at the moment. Please check back soon.";
const ACCOUNT_CLOSED = "This account was closed. To use Legiit Intelligence again, sign up with the same email address and follow the link we send you.";
const LINK_NEEDED = "That link has expired. Ask for a new password email and use the newest link.";

const LINK_MESSAGES: Record<ConfirmLinkFailureCode, string> = {
  invalid: "This link is not valid. It may have been copied incompletely. Ask for a new email and use the newest link.",
  expired: "This link has expired or has already been used. Ask for a new email and use the newest link.",
  busy: BUSY,
  rate_limited: "Too many attempts. Please try again in a few minutes.",
  signups_closed: SIGNUPS_CLOSED,
  account_closed: ACCOUNT_CLOSED,
  unavailable: TRY_AGAIN,
};

function fail(code: FlowFailureCode, message: string): FlowFailure {
  return { ok: false, code, message };
}

function busy(): FlowFailure {
  return { ok: false, code: "busy", message: BUSY, retryAfterSeconds: 60 };
}

function linkFailure(code: ConfirmLinkFailureCode): ConfirmLinkResult {
  return { ok: false, code, message: LINK_MESSAGES[code] };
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

/** The auth server's own rate limit: it is shared by every customer, so this means "busy", not "wrong". */
function isBusy(error: AuthFailure): boolean {
  return error.status === 429 || error.code === "over_request_rate_limit";
}

/** The auth service itself is failing or cannot be reached, as opposed to refusing this request. */
function isOutage(error: AuthFailure): boolean {
  const status = error.status ?? 0;
  return status === 0 || status >= 500;
}

function safeErrorText(err: unknown): string {
  if (isAuthError(err)) return authErrorLabel(err);
  return describeError(err).slice(0, 300);
}

async function unavailable(step: string, err: unknown): Promise<FlowFailure> {
  if (err instanceof MissingConfigError) {
    await logEvent("error", "auth", `Account step refused: ${step}: ${err.variable} is not configured`, { variable: err.variable }, "auth_config_missing");
  } else {
    await logEvent("error", "auth", `Account step failed: ${step}`, { error: safeErrorText(err) }, "auth_step_failed");
  }
  return fail("unavailable", TRY_AGAIN);
}

/** Wait until at least `minimumMs` have passed since `startedAt` (a `performance.now()` reading). */
async function settle(startedAt: number, minimumMs: number): Promise<void> {
  const remaining = minimumMs - (performance.now() - startedAt);
  if (remaining > 0) await new Promise<void>((resolve) => setTimeout(resolve, remaining));
}

/** A password nobody knows, strong enough for any password policy of the shared auth project. */
function randomPassword(): string {
  return `${randomBytes(36).toString("base64url")}aA1!`;
}

/** Seconds since the customer last opened an emailed link in this session, or null when they never did. */
function linkProofAgeSeconds(amr: unknown, now: Date): number | null {
  if (!Array.isArray(amr)) return null;
  let newest: number | null = null;
  for (const entry of amr) {
    if (typeof entry !== "object" || entry === null) continue;
    const { method, timestamp } = entry as { method?: unknown; timestamp?: unknown };
    if (typeof method !== "string" || !LINK_METHODS.has(method) || typeof timestamp !== "number") continue;
    if (newest === null || timestamp > newest) newest = timestamp;
  }
  return newest === null ? null : Math.floor(now.getTime() / 1000) - newest;
}

/**
 * Accounts that existed before this product: their profile here was created more than a day after
 * the account itself.
 */
export function isLegacyAccount(profileCreatedAt: string, accountCreatedAt: string): boolean {
  return Date.parse(profileCreatedAt) - Date.parse(accountCreatedAt) > DAY_MS;
}

async function signOutHere(db: Db): Promise<void> {
  try {
    await db.auth.signOut({ scope: "local" });
  } catch {
    // The caller clears the cookies as well where it can.
  }
}

// ---------------------------------------------------------------------------------------------
// Emails
// ---------------------------------------------------------------------------------------------

type AccountMail = { to: string; userId: string | null; kind: string; content: EmailContent; redactRecipient?: boolean };

/** Send an account email now and wait for the result. True when it was handed to the mail service. */
async function sendAccountEmail(d: FlowDeps, mail: AccountMail): Promise<boolean> {
  const result = await d.sendEmail({
    to: mail.to,
    subject: mail.content.subject,
    html: mail.content.html,
    text: mail.content.text,
    kind: mail.kind,
    userId: mail.userId,
    essential: true,
    redactRecipient: mail.redactRecipient,
  });
  return result.status === "sent";
}

/** A fresh one-time token from the auth server. A recovery token never creates an account. */
async function oneTimeToken(email: string, type: EmailLinkType): Promise<string> {
  const admin = svc().auth.admin;
  const link = type === "signup" ? await admin.generateLink({ type: "signup", email, password: randomPassword() }) : await admin.generateLink({ type: "recovery", email });
  if (link.error || !link.data.properties) throw new Error(`could not create a one-time link (${authErrorLabel(link.error)})`);
  return link.data.properties.hashed_token;
}

function sitePath(path: string): string {
  return `${env.linkSiteUrl()}${path}`;
}

/**
 * Email a confirmation link for an account that has not been confirmed. Our own accounts get a
 * sign-up token (their password is one nobody knows). An account created elsewhere may carry a
 * password typed before the address was proven: it gets a recovery token, and using that link
 * removes that password; either way the owner then chooses the password.
 */
async function sendConfirmation(d: FlowDeps, email: string, account: { userId: string; choosePassword: boolean }): Promise<boolean> {
  const type: EmailLinkType = account.choosePassword ? "signup" : "recovery";
  const url = signEmailLink({ tokenHash: await oneTimeToken(email, type), type, intent: "confirm", next: WELCOME_PATH }, d.now());
  return sendAccountEmail(d, { to: email, userId: account.userId, kind: "confirm_email", content: confirmEmail({ url }) });
}

async function sendReopen(d: FlowDeps, email: string, userId: string): Promise<boolean> {
  const url = signEmailLink({ tokenHash: await oneTimeToken(email, "recovery"), type: "recovery", intent: "reopen", next: WELCOME_PATH }, d.now());
  return sendAccountEmail(d, { to: email, userId, kind: "reopen_account", content: reopenAccount({ url }) });
}

async function sendReset(d: FlowDeps, email: string, userId: string): Promise<boolean> {
  const url = signEmailLink({ tokenHash: await oneTimeToken(email, "recovery"), type: "recovery", intent: "reset", next: DEFAULT_SIGNED_IN_PATH }, d.now());
  return sendAccountEmail(d, { to: email, userId, kind: "reset_password", content: resetPassword({ url }) });
}

function sendAlreadyRegistered(d: FlowDeps, email: string, userId: string): Promise<boolean> {
  return sendAccountEmail(d, {
    to: email,
    userId,
    kind: "already_registered",
    content: alreadyRegistered({ loginUrl: sitePath(LOGIN_PATH), forgotUrl: sitePath(FORGOT_PASSWORD_PATH) }),
  });
}

function sendNoAccount(d: FlowDeps, email: string): Promise<boolean> {
  return sendAccountEmail(d, { to: email, userId: null, kind: "no_account", content: noAccount({ signupUrl: sitePath(SIGNUP_PATH) }), redactRecipient: true });
}

function sendAccountWasClosed(d: FlowDeps, email: string, userId: string): Promise<boolean> {
  return sendAccountEmail(d, { to: email, userId, kind: "account_closed_notice", content: accountWasClosed({ signupUrl: sitePath(SIGNUP_PATH) }) });
}

// ---------------------------------------------------------------------------------------------
// Admission: the checks every account passes before it can use this product
// ---------------------------------------------------------------------------------------------

type Admission = { ok: true; profile: Profile; isNewAccount: boolean; landing: string } | FlowFailure;

async function sendWelcomeOnce(d: FlowDeps, userId: string, email: string, profile: Profile): Promise<void> {
  // Claim first, send second: two sign-ins at the same moment cannot both send it.
  const claimed = unwrapRows(
    await svc().from("profiles").update({ welcome_email_sent_at: d.now().toISOString() }).eq("user_id", userId).is("welcome_email_sent_at", null).select("user_id"),
    "claim welcome email",
  );
  if (claimed.length === 0) return;
  const sent = await sendAccountEmail(d, {
    to: email,
    userId,
    kind: "welcome",
    content: welcome({ name: profile.display_name, todayUrl: sitePath(DEFAULT_SIGNED_IN_PATH), researchUrl: sitePath("/research") }),
  });
  // Not sent: release the claim so that the next sign-in tries again.
  if (!sent) await svc().from("profiles").update({ welcome_email_sent_at: null }).eq("user_id", userId);
}

/**
 * Let a signed-in account into this product. A closed account is refused. An account that has
 * never used this product (no profile: created by the previous application, or straight through
 * the auth API) passes the same checks as a sign-up first: sign-ups open, and the per-address
 * sign-up limit (finding 5b). Then the profile, the referral and, for a new account, the welcome
 * email. On refusal the session is ended.
 */
async function admitAccount(db: Db, user: User, meta: RequestMeta, d: FlowDeps): Promise<Admission> {
  const state = await accountState(user.id);
  if (state.closedAt) {
    await signOutHere(db);
    return fail("account_closed", ACCOUNT_CLOSED);
  }
  if (!state.hasProfile) {
    const policy = await getPolicy();
    if (!policy.usage.signupsOpen) {
      await signOutHere(db);
      return fail("signups_closed", SIGNUPS_CLOSED);
    }
    const perIp = await takeLimit(buckets.signUpIp(meta.ip), { limit: policy.usage.signupsPerIpPerHour, windowSeconds: 3600 });
    if (!perIp.allowed) {
      await signOutHere(db);
      return rateLimited(perIp);
    }
    await attachReferral(user.id, meta.referralCode);
  }

  const profile = await ensureProfileForAccount(user.id);
  const isNewAccount = profile.onboarding_status === "pending";
  try {
    if (user.email_confirmed_at) {
      if (profile.referred_by) await markReferralVerified(user.id);
      if (user.email && !profile.welcome_email_sent_at && createdByThisProduct(user.app_metadata) && !isLegacyAccount(profile.created_at, user.created_at)) {
        await sendWelcomeOnce(d, user.id, user.email, profile);
      }
    }
  } catch (err) {
    await logEvent("warn", "auth", "A sign-in finished without its follow-up steps", { error: safeErrorText(err) }, "signin_followup_failed");
  }
  return { ok: true, profile, isNewAccount, landing: isNewAccount ? WELCOME_PATH : DEFAULT_SIGNED_IN_PATH };
}

// ---------------------------------------------------------------------------------------------
// Sign up, resend, forgot password
// ---------------------------------------------------------------------------------------------

type SendOutcome = "sent" | "failed" | "invalid";

/** What a sign-up or resend sends to an address that has an account. Only its mailbox learns that. */
async function emailExistingAccount(d: FlowDeps, email: string, account: AccountLookup, opts: { signUp: boolean; firstName: string | null; meta: RequestMeta }): Promise<boolean> {
  if (account.disabled) return true; // nothing is sent; the answer stays the same
  if (account.closedAt) return opts.signUp ? sendReopen(d, email, account.userId) : sendAccountWasClosed(d, email, account.userId);
  if (!account.emailConfirmed) {
    if (opts.signUp) {
      // Signed up before but never confirmed, perhaps by someone else: the attempt that is
      // confirmed decides the referral and the first name.
      await resetUnverifiedReferral(account.userId);
      await attachReferral(account.userId, opts.meta.referralCode);
      if (account.hasProfile) await setSignUpName(account.userId, opts.firstName);
      else if (account.createdHere) await ensureProfileForAccount(account.userId, { displayName: opts.firstName });
    }
    return sendConfirmation(d, email, account);
  }
  return sendAlreadyRegistered(d, email, account.userId);
}

async function startAccount(d: FlowDeps, email: string, firstName: string | null, meta: RequestMeta): Promise<SendOutcome> {
  let account = await findAccountByEmail(email);
  if (!account) {
    const created = await svc().auth.admin.createUser({
      email,
      password: randomPassword(),
      email_confirm: false,
      app_metadata: { [CHOOSE_PASSWORD_FLAG]: true, [ORIGIN_FLAG]: ORIGIN_VALUE },
    });
    if (!created.error && created.data.user) {
      const user = created.data.user;
      // The profile is created now: a slow confirmation is never mistaken for an older account.
      await ensureProfileForAccount(user.id, { displayName: firstName });
      const referred = await attachReferral(user.id, meta.referralCode);
      await audit(user.id, "account.signup", user.id, { referred });
      return (await sendConfirmation(d, email, { userId: user.id, choosePassword: true })) ? "sent" : "failed";
    }
    const code = created.error?.code ?? "";
    if (code === "validation_failed" || code === "email_address_invalid" || code === "email_address_not_authorized") return "invalid";
    if (code !== "email_exists" && code !== "user_already_exists") throw new Error(`could not create an account (${authErrorLabel(created.error)})`);
    // Someone signed the same address up at the same moment.
    account = await findAccountByEmail(email);
    if (!account) throw new Error("an account reported as existing could not be found");
  }
  return (await emailExistingAccount(d, email, account, { signUp: true, firstName, meta })) ? "sent" : "failed";
}

/** The combined daily cap on account emails to one address, taken before anything is looked up. */
function takeMailAllowance(d: FlowDeps, email: string): Promise<LimitResult> {
  return takeLimit(buckets.mailTo(email), d.limits.mailPerRecipient);
}

/**
 * Start a new account: email (and optional first name) only. The answer is the same whether or not
 * the address is registered: a new address gets a confirmation link; an unconfirmed account a
 * fresh one; a confirmed account a "you already have an account" email without any link that
 * changes something; a closed account a link to start again.
 */
export async function signUp(input: unknown, meta: RequestMeta, deps: Partial<FlowDeps> = {}): Promise<MessageResult> {
  const d = resolveDeps(deps);
  const parsed = readInput(signUpSchema, input);
  if (!parsed.ok) return parsed.failure;
  const { email } = parsed.data;
  const firstName = parsed.data.firstName ?? null;

  try {
    const policy = await getPolicy();
    if (!policy.usage.signupsOpen) return fail("signups_closed", SIGNUPS_CLOSED);
    const perIp = await takeLimit(buckets.signUpIp(meta.ip), { limit: policy.usage.signupsPerIpPerHour, windowSeconds: 3600 });
    if (!perIp.allowed) return rateLimited(perIp);
    const perEmail = await takeLimit(buckets.signUpEmail(email), d.limits.signUpPerEmail);
    if (!perEmail.allowed) return rateLimited(perEmail);
    const mail = await takeMailAllowance(d, email);
    if (!mail.allowed) return rateLimited(mail);
  } catch (err) {
    return unavailable("sign-up checks", err);
  }

  const startedAt = performance.now();
  try {
    const outcome = await startAccount(d, email, firstName, meta);
    if (outcome === "invalid") return invalid({ email: "Enter a valid email address." });
    return outcome === "sent" ? { ok: true, message: CHECK_EMAIL_MESSAGE } : fail("email_failed", EMAIL_FAILED);
  } catch (err) {
    return await unavailable("sign-up", err);
  } finally {
    await settle(startedAt, d.minDurationMs.signUp);
  }
}

/**
 * Send the confirmation email again. Same answer for every address; an unknown address is told
 * by email that it has no account (nothing is created).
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
    const mail = await takeMailAllowance(d, email);
    if (!mail.allowed) return rateLimited(mail);
  } catch (err) {
    return unavailable("resend checks", err);
  }

  const startedAt = performance.now();
  try {
    const account = await findAccountByEmail(email);
    const sent = account ? await emailExistingAccount(d, email, account, { signUp: false, firstName: null, meta }) : await sendNoAccount(d, email);
    return sent ? { ok: true, message: CHECK_EMAIL_MESSAGE } : fail("email_failed", EMAIL_FAILED);
  } catch (err) {
    return await unavailable("resend", err);
  } finally {
    await settle(startedAt, d.minDurationMs.other);
  }
}

/**
 * Email a link to choose a new password. Same answer for every address: a confirmed account gets a
 * password link, an unconfirmed one a confirmation link, an unknown address an email saying it
 * has no account.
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
    const mail = await takeMailAllowance(d, email);
    if (!mail.allowed) return rateLimited(mail);
  } catch (err) {
    return unavailable("password reset checks", err);
  }

  const startedAt = performance.now();
  try {
    const account = await findAccountByEmail(email);
    let sent: boolean;
    if (!account) sent = await sendNoAccount(d, email);
    else if (account.disabled) sent = true;
    else if (account.closedAt) sent = await sendAccountWasClosed(d, email, account.userId);
    else if (!account.emailConfirmed) sent = await sendConfirmation(d, email, account);
    else sent = await sendReset(d, email, account.userId);
    return sent ? { ok: true, message: CHECK_EMAIL_MESSAGE } : fail("email_failed", EMAIL_FAILED);
  } catch (err) {
    return await unavailable("password reset", err);
  } finally {
    await settle(startedAt, d.minDurationMs.other);
  }
}

// ---------------------------------------------------------------------------------------------
// Sign in and out
// ---------------------------------------------------------------------------------------------

/** Give back an attempt counted for this address: only wrong passwords count against it. */
async function giveBack(bucket: string, rule: { limit: number; windowSeconds: number }, counted: LimitResult): Promise<void> {
  try {
    const back = await takeLimit(bucket, { ...rule, cost: -1 });
    // The attempt was counted in a window that has ended since, so there was nothing to give back
    // in this one: undo, or the address would start the new window with an attempt to spare.
    if (back.resetAt.getTime() !== counted.resetAt.getTime()) await takeLimit(bucket, { ...rule, cost: 1 });
  } catch {
    // The counter resets by itself.
  }
}

/**
 * The right password for an account that was never confirmed (created elsewhere with a password
 * typed before the address was proven). The answer stays "incorrect"; the mailbox gets a fresh
 * confirmation link, within the daily cap for that address.
 */
async function offerConfirmation(d: FlowDeps, email: string): Promise<void> {
  try {
    const mail = await takeMailAllowance(d, email);
    if (!mail.allowed) return;
    const account = await findAccountByEmail(email);
    if (!account || account.disabled || account.closedAt || account.emailConfirmed) return;
    await sendConfirmation(d, email, account);
  } catch (err) {
    await logEvent("warn", "auth", "Could not send a confirmation link after a sign-in attempt", { error: safeErrorText(err) }, "confirm_offer_failed");
  }
}

/**
 * Sign in with email and password on the cookie-bound client. A wrong password, an unknown
 * address, an unconfirmed account and a blocked account all give the same answer.
 */
export async function signIn(input: unknown, meta: RequestMeta, deps: Partial<FlowDeps> = {}): Promise<SignInResult> {
  const d = resolveDeps(deps);
  const parsed = readInput(signInSchema, input);
  if (!parsed.ok) return parsed.failure;
  const { email, password, next } = parsed.data;

  try {
    const ipBucket = buckets.signInIp(meta.ip);
    const perIp = await takeLimit(ipBucket, d.limits.signInPerIp);
    if (!perIp.allowed) return rateLimited(perIp);
    const netBucket = buckets.signInEmailNetwork(email, meta.ip);
    const perNetwork = await takeLimit(netBucket, d.limits.signInPerEmailNetwork);
    if (!perNetwork.allowed) return rateLimited(perNetwork);
    const emailBucket = buckets.signInEmail(email);
    const perEmail = await takeLimit(emailBucket, d.limits.signInPerEmail);
    if (!perEmail.allowed) {
      await giveBack(netBucket, d.limits.signInPerEmailNetwork, perNetwork);
      return rateLimited(perEmail);
    }
    const forgive = async () => {
      await giveBack(netBucket, d.limits.signInPerEmailNetwork, perNetwork);
      await giveBack(emailBucket, d.limits.signInPerEmail, perEmail);
    };
    // When the attempt never reached a verdict (we or the sign-in service were busy), it counts nowhere.
    const forgiveAll = async () => {
      await forgive();
      await giveBack(ipBucket, d.limits.signInPerIp, perIp);
    };
    const everyone = await takeLimit(buckets.signInAll(d.globalScope), { limit: d.authBudget.passwordSignInsPerMinute, windowSeconds: 60 });
    if (!everyone.allowed) {
      await forgiveAll();
      return busy();
    }

    const startedAt = performance.now();
    const db = await d.sessionClient();
    const { data, error } = await db.auth.signInWithPassword({ email, password });
    if (error || !data.user || !data.session) {
      await settle(startedAt, d.minDurationMs.other);
      if (!error) return await unavailable("sign-in", new Error("no session returned"));
      if (isBusy(error)) {
        await forgiveAll();
        return busy();
      }
      if (isOutage(error)) {
        await forgiveAll();
        return await unavailable("sign-in", error);
      }
      if (error.code === "email_not_confirmed") await offerConfirmation(d, email);
      return fail("invalid_credentials", WRONG_CREDENTIALS);
    }

    await forgive();
    const user = data.user;
    if (mustChoosePassword(user.app_metadata)) {
      // Only its owner, through an emailed link, can give such an account a password.
      await signOutHere(db);
      return fail("invalid_credentials", WRONG_CREDENTIALS);
    }
    const admitted = await admitAccount(db, user, meta, d);
    if (!admitted.ok) return admitted;
    return { ok: true, userId: user.id, isNewAccount: admitted.isNewAccount, redirectTo: safeNextPath(next, admitted.landing) };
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
// Email links (POST from the confirm page)
// ---------------------------------------------------------------------------------------------

/**
 * What the "Confirm" button on `/auth/confirm` does. The link's signature and age are checked in
 * code first, so links that are not ours never reach the auth server; then the one-time token is
 * verified on the cookie-bound client (which signs the customer in). Confirming and resetting lead
 * to "choose a password"; reopening a closed account leads to the welcome page.
 */
export async function confirmEmailLink(params: Record<string, unknown>, meta: RequestMeta, deps: Partial<FlowDeps> = {}): Promise<ConfirmLinkResult> {
  const d = resolveDeps(deps);
  let check: ReturnType<typeof verifyEmailLink>;
  try {
    check = verifyEmailLink(params, d.now());
  } catch (err) {
    // The signing secret is missing (a configuration problem the operator console reports).
    await logEvent("error", "auth", "Account step failed: confirm link", { error: safeErrorText(err) }, "auth_step_failed");
    return linkFailure("unavailable");
  }
  if (!check.ok) return linkFailure(check.reason);
  const link = check.link;

  try {
    const perIp = await takeLimit(buckets.confirmIp(meta.ip), d.limits.confirmPerIp);
    if (!perIp.allowed) return linkFailure("rate_limited");
    const everyone = await takeLimit(buckets.verifyAll(d.globalScope), { limit: d.authBudget.linkVerificationsPerMinute, windowSeconds: 60 });
    if (!everyone.allowed) return linkFailure("busy");

    const db = await d.sessionClient();
    const { data, error } = await db.auth.verifyOtp({ token_hash: link.tokenHash, type: link.type });
    if (error || !data.user || !data.session) {
      if (error && isBusy(error)) return linkFailure("busy");
      if (!error || isOutage(error)) {
        await logEvent("error", "auth", "Account step failed: confirm link", { error: authErrorLabel(error) }, "auth_step_failed");
        return linkFailure("unavailable");
      }
      // Used already, expired at the auth server, or replaced by a newer link.
      return linkFailure("expired");
    }
    const user = data.user;
    const withNext = (path: string) => (link.next !== DEFAULT_SIGNED_IN_PATH && link.next !== WELCOME_PATH ? `${path}?next=${encodeURIComponent(link.next)}` : path);

    if (link.intent === "reopen") {
      await reopenProfile(user.id);
      const admitted = await admitAccount(db, user, meta, d);
      if (!admitted.ok) return linkFailure(admitted.code === "signups_closed" || admitted.code === "account_closed" || admitted.code === "rate_limited" ? admitted.code : "unavailable");
      await audit(user.id, "account.reopen", user.id, {});
      return { ok: true, intent: link.intent, userId: user.id, redirectTo: safeNextPath(link.next, admitted.landing) };
    }

    if (link.intent === "confirm" && !mustChoosePassword(user.app_metadata)) {
      // Whatever password the account had was typed before the address was proven, and using a
      // recovery token has removed it: the owner chooses one now, before the account is usable.
      const marked = await svc().auth.admin.updateUserById(user.id, { app_metadata: { [CHOOSE_PASSWORD_FLAG]: true } });
      if (marked.error) {
        await signOutHere(db);
        return linkFailure("unavailable");
      }
    }
    await audit(user.id, link.intent === "confirm" ? "account.confirm" : "account.recovery", user.id, {});
    return { ok: true, intent: link.intent, userId: user.id, redirectTo: withNext(RESET_PASSWORD_PATH) };
  } catch (err) {
    await logEvent("error", "auth", "Account step failed: confirm link", { error: safeErrorText(err) }, "auth_step_failed");
    return linkFailure("unavailable");
  }
}

// ---------------------------------------------------------------------------------------------
// Passwords
// ---------------------------------------------------------------------------------------------

type PasswordCheck = "ok" | "wrong" | "rate_limited" | "busy" | "unavailable";

/** Check a password that the signed-in customer typed again, without touching their session. */
async function checkCurrentPassword(d: FlowDeps, account: { userId: string; email: string }, password: string): Promise<PasswordCheck> {
  const bucket = buckets.passwordCheck(account.userId);
  const limit = await takeLimit(bucket, d.limits.passwordCheckPerUser);
  if (!limit.allowed) return "rate_limited";
  // A check that never reached a verdict (busy, outage) does not count against the account.
  const forgive = () => giveBack(bucket, d.limits.passwordCheckPerUser, limit);
  const everyone = await takeLimit(buckets.signInAll(d.globalScope), { limit: d.authBudget.passwordSignInsPerMinute, windowSeconds: 60 });
  if (!everyone.allowed) {
    await forgive();
    return "busy";
  }
  const client = d.passwordClient();
  const { data, error } = await client.auth.signInWithPassword({ email: account.email, password });
  if (error || !data.user) {
    if (error && isBusy(error)) {
      await forgive();
      return "busy";
    }
    if (error && isOutage(error)) {
      await forgive();
      return "unavailable";
    }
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
  if (check === "busy") return busy();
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

/** Every live API key of the account stops working (a password was set through an emailed link). */
async function revokeAllApiKeys(userId: string, now: Date, reason: string): Promise<number> {
  const revoked = unwrapRows(
    await svc().from("api_keys").update({ revoked_at: now.toISOString() }).eq("user_id", userId).is("revoked_at", null).select("id"),
    "revoke API keys",
  );
  if (revoked.length > 0) await audit(userId, "api_key.revoke_all", userId, { reason, count: revoked.length });
  return revoked.length;
}

/**
 * Choose a password. Allowed in a session opened from an emailed link within the last hour
 * (confirming the address, or password recovery), or together with the current password.
 *
 * When the password is set through an emailed link, every API key of the account is revoked and
 * every other session is ended: whoever held them before the owner proved the address loses them.
 * An account that had no password yet (new, or confirmed from a link) becomes usable here.
 */
export async function updatePassword(input: unknown, meta: RequestMeta, deps: Partial<FlowDeps> = {}): Promise<RedirectResult> {
  const d = resolveDeps(deps);
  try {
    const db = await d.sessionClient();
    // The account as the auth server sees it now (app_metadata may have changed since the token was issued).
    const current = await db.auth.getUser();
    if (current.error || !current.data.user) {
      if (current.error && isBusy(current.error)) return busy();
      if (current.error && current.error.name !== "AuthSessionMissingError" && isOutage(current.error)) return await unavailable("password change", current.error);
      return fail("recovery_required", LINK_NEEDED);
    }
    const user = current.data.user;
    // The token's own record of how this session was opened (signature and expiry are checked).
    const verified = await db.auth.getClaims();
    const claims = verified.data?.claims;
    // The auth server busy or failing (its signing keys could not be fetched) is never "expired".
    if (verified.error && isBusy(verified.error)) return busy();
    if (verified.error && isOutage(verified.error)) return await unavailable("password change", verified.error);
    if (verified.error || !claims || claims.sub !== user.id) return fail("recovery_required", LINK_NEEDED);
    const email = user.email ?? null;

    const parsed = readInput(newPasswordSchema, input);
    if (!parsed.ok) return parsed.failure;
    const { password, currentPassword, next } = parsed.data;
    const problem = passwordProblem(password, email);
    if (problem) return invalid({ password: problem });

    const choosing = mustChoosePassword(user.app_metadata);
    const age = linkProofAgeSeconds(claims.amr, d.now());
    const viaLink = age !== null && age >= -60 && age <= LINK_PROOF_SECONDS;
    if (!viaLink) {
      if (choosing) return fail("recovery_required", "This link has expired. Ask for a new email and use the newest link.");
      if (!currentPassword || !email) {
        return fail("recovery_required", "For your security, use the link in a password email to choose a new password. You can ask for one with \"Forgot password\".");
      }
      const check = await checkCurrentPassword(d, { userId: user.id, email }, currentPassword);
      if (check !== "ok") return passwordCheckFailure(check, "currentPassword");
    }

    const limit = await takeLimit(buckets.passwordUpdate(user.id), d.limits.passwordUpdatePerUser);
    if (!limit.allowed) return rateLimited(limit);

    const updated = await db.auth.updateUser({ password });
    if (updated.error || !updated.data.user) {
      const error = updated.error;
      if (error?.code === "same_password") return invalid({ password: "Choose a password that is different from your current one." });
      if (error?.code === "weak_password") return invalid({ password: weakPasswordMessage((error as { reasons?: unknown }).reasons) });
      if (error && isBusy(error)) return busy();
      if (error && !isOutage(error)) return fail("recovery_required", LINK_NEEDED);
      return await unavailable("password change", error ?? new Error("no account returned"));
    }

    if (viaLink) await revokeAllApiKeys(user.id, d.now(), "password_set_by_email_link");
    try {
      // Every other browser and device of the account is signed out; this one stays signed in.
      const others = await db.auth.signOut({ scope: "others" });
      if (others.error) throw others.error;
    } catch (err) {
      await logEvent("warn", "auth", "Other sessions could not be signed out after a password change", { error: safeErrorText(err) }, "signout_others_failed");
    }
    if (choosing) {
      const cleared = await svc().auth.admin.updateUserById(user.id, { app_metadata: { [CHOOSE_PASSWORD_FLAG]: null } });
      if (cleared.error) {
        // The password is set, but the account is not usable yet: the same form finishes it.
        await logEvent("error", "auth", "Could not clear the choose-password mark of an account", { error: authErrorLabel(cleared.error) }, "flag_clear_failed");
        return fail("unavailable", TRY_AGAIN);
      }
    }
    await audit(user.id, "account.password_change", user.id, { via: viaLink ? "email_link" : "current_password" });

    const admitted = await admitAccount(db, user, meta, d);
    if (!admitted.ok) return admitted;
    return { ok: true, redirectTo: safeNextPath(next, admitted.landing) };
  } catch (err) {
    return unavailable("password change", err);
  }
}

/**
 * Which password form `/reset-password` shows for this request's session. Reads only; changes nothing.
 * - choose: a new account, opened from an emailed link, choosing its first password;
 * - reset: opened from an emailed link within the last hour, so no current password is asked for
 *   (also for an account of the other Legiit service that has not used this product yet);
 * - change: an ordinary session: the current password must be typed as well;
 * - expired: an account that still has to choose its password, but its link proof is too old;
 * - signed_out / unavailable: no usable session, or the auth server could not answer.
 *
 * `updatePassword` decides again on submit; this only picks the right fields and wording.
 */
export type PasswordFormMode = "choose" | "reset" | "change" | "expired" | "signed_out" | "unavailable";
/** The mode, and the account's address (for password managers; null when signed out). */
export type PasswordFormView = { mode: PasswordFormMode; email: string | null };

type FormSession = { db: Db; user: User; choosing: boolean; newcomer: boolean };

/**
 * The session the password form works with. A newcomer is an account of the other Legiit service
 * that has never used this product (no profile here): it may only choose a new password from an
 * emailed link, and `updatePassword` admits it (sign-up checks, profile) when it does.
 */
function formSession(state: Awaited<ReturnType<typeof getSessionState>>): FormSession | null {
  switch (state.status) {
    case "signed_in":
      return { db: state.actor.db, user: state.user, choosing: false, newcomer: false };
    case "choose_password":
      return { db: state.db, user: state.user, choosing: true, newcomer: false };
    case "signed_out":
      return state.newcomer ? { db: state.newcomer.db, user: state.newcomer.user, choosing: false, newcomer: true } : null;
    case "unavailable":
      return null;
  }
}

export async function passwordFormMode(now: Date): Promise<PasswordFormView> {
  const state = await getSessionState();
  if (state.status === "unavailable") return { mode: "unavailable", email: null };
  const session = formSession(state);
  if (!session) return { mode: "signed_out", email: null };
  const { db, user, choosing, newcomer } = session;
  const email = user.email ?? null;
  try {
    const verified = await db.auth.getClaims();
    const claims = verified.data?.claims;
    if (verified.error || !claims || claims.sub !== user.id) {
      if (verified.error && (isBusy(verified.error) || isOutage(verified.error))) return { mode: "unavailable", email: null };
      if (newcomer) return { mode: "signed_out", email: null };
      return { mode: choosing ? "expired" : "change", email };
    }
    const age = linkProofAgeSeconds(claims.amr, now);
    const viaLink = age !== null && age >= -60 && age <= LINK_PROOF_SECONDS;
    if (choosing) return { mode: viaLink ? "choose" : "expired", email };
    if (newcomer) return viaLink ? { mode: "reset", email } : { mode: "signed_out", email: null };
    return { mode: viaLink ? "reset" : "change", email };
  } catch {
    return { mode: "unavailable", email: null };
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

/** The cost ledger keeps its numbers but forgets what the customer's calls were and whose they were. */
const FORGET_CALL = { user_id: null, run_id: null, job_id: null, tool_calls: null } as const;

/** Research is removed run by run, in batches, children first. */
async function purgeResearch(db: Db, userId: string): Promise<void> {
  for (let round = 0; round < 5000; round += 1) {
    const runs = unwrapRows(await db.from("research_runs").select("id").eq("user_id", userId).limit(100), "delete account: list research");
    if (runs.length === 0) return;
    const ids = runs.map((run) => run.id);
    await step("searches of a run", db.from("run_searches").delete().in("run_id", ids));
    await step("posts of a run", db.from("run_posts").delete().in("run_id", ids));
    await step("creators of a run", db.from("run_creators").delete().in("run_id", ids));
    await step("cost ledger of a run", db.from("provider_calls").update(FORGET_CALL).in("run_id", ids));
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
 * The shown follower count of each topic the customer followed, counted again without them (as
 * unfollowing does). Best effort: a count that cannot be stored now is corrected by the next follow.
 */
async function recountFollowers(db: Db, topicIds: string[]): Promise<void> {
  for (const topicId of new Set(topicIds)) {
    try {
      const counted = await db.from("user_topics").select("topic_id", { count: "exact", head: true }).eq("topic_id", topicId);
      if (counted.error) continue;
      await db.from("topics").update({ follower_count: counted.count ?? 0 }).eq("id", topicId);
    } catch {
      // The deletion itself must not fail over a display count.
    }
  }
}

/** The customer's jobs, in batches; ledger rows that point at them forget the link first. */
async function purgeJobs(db: Db, userId: string): Promise<void> {
  for (let round = 0; round < 5000; round += 1) {
    const jobs = unwrapRows(await db.from("jobs").select("id").eq("user_id", userId).limit(200), "delete account: list jobs");
    if (jobs.length === 0) return;
    const ids = jobs.map((job) => job.id);
    await step("cost ledger of a job", db.from("provider_calls").update(FORGET_CALL).in("job_id", ids));
    await step("jobs", db.from("jobs").delete().in("id", ids).eq("user_id", userId));
  }
  throw new DbError("delete account: too many jobs to remove in one go", null);
}

/**
 * Remove everything in the `intel` schema that belongs to one customer, in dependency order
 * (explicit deletes; the database's own cascades are only the safety net). Shared library rows
 * (posts, creators, topics, findings, creator reports, the cost ledger) stay, without any link to
 * the customer. `keepProfile`: the profile row stays (it is emptied and closed afterwards).
 * Every statement is safe to repeat, so a failed deletion can simply be tried again.
 */
async function purgeCustomerData(userId: string, email: string | null, now: Date, opts: { keepProfile: boolean }): Promise<void> {
  const db = svc();

  // Access first: API keys stop working and shared links stop resolving before anything else.
  await step("revoke API keys", db.from("api_keys").update({ revoked_at: now.toISOString() }).eq("user_id", userId).is("revoked_at", null));
  const keyIds = unwrapRows(await db.from("api_keys").select("id").eq("user_id", userId), "delete account: list API keys").map((row) => row.id);
  await step("shares", db.from("shares").delete().eq("user_id", userId));

  await step("saved items", db.from("saved_items").delete().eq("user_id", userId));
  await step("watchlist items", db.from("watchlist_items").delete().eq("user_id", userId));
  await step("watchlists", db.from("watchlists").delete().eq("user_id", userId));
  await step("finding state", db.from("user_finding_state").delete().eq("user_id", userId));
  const followed = unwrapRows(await db.from("user_topics").select("topic_id").eq("user_id", userId), "delete account: list followed topics").map((row) => row.topic_id);
  await step("topics", db.from("user_topics").delete().eq("user_id", userId));
  await recountFollowers(db, followed);
  await step("daily briefs", db.from("daily_briefs").delete().eq("user_id", userId));
  await step("drafts", db.from("content_drafts").delete().eq("user_id", userId));
  await step("messages", db.from("research_messages").delete().eq("user_id", userId));
  await purgeResearch(db, userId);
  await step("research sessions", db.from("research_sessions").delete().eq("user_id", userId));
  await purgeJobs(db, userId);

  // Rows that are not the customer's own, but remember who asked for them.
  // A creator ranking entry the customer opted in stays as a record, unlisted and unlinked.
  await step("ranking entries", db.from("ranking_entries").update({ submitted_by: null, status: "removed" }).eq("submitted_by", userId));
  // Kept for the creator's history, but marked so they are never handed to visitors as theirs.
  await step("creator reports", db.from("creator_reports").update({ requested_by: null, requested_via: "agent" }).eq("requested_by", userId));
  await step("cost ledger", db.from("provider_calls").update(FORGET_CALL).eq("user_id", userId));
  await step("removal requests", db.from("removal_requests").update({ resolved_by: null }).eq("resolved_by", userId));
  await step("settings", db.from("settings").update({ updated_by: null }).eq("updated_by", userId));
  await step("roles granted", db.from("user_roles").update({ granted_by: null }).eq("granted_by", userId));

  // The trail of the account's own actions goes; operator actions stay, without the name.
  for (const prefix of ["account.", "api_key.", "profile."]) {
    await step("account history", db.from("audit_log").delete().eq("actor_user_id", userId).like("action", `${prefix}%`));
  }
  await step("account history", db.from("audit_log").delete().eq("target", userId).in("action", ["admin.grant", "admin.revoke"]));
  await step("audit actor", db.from("audit_log").update({ actor_user_id: null }).eq("actor_user_id", userId));
  await step("audit target", db.from("audit_log").update({ target: null }).eq("target", userId));
  // Operational events written by an earlier version could name the account.
  await step("events", db.from("system_events").delete().eq("detail->>userId", userId));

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
  if (!opts.keepProfile) await step("profile", db.from("profiles").delete().eq("user_id", userId));

  // Counters, by their exact names (finding 8): usage, password checks, API requests, and the
  // address-keyed limits. Address-and-network buckets cannot be named; they expire in two days.
  const names = accountBucketNames({ userId, email, apiKeyIds: keyIds, usageKinds: ALLOWANCE_KINDS });
  for (let i = 0; i < names.length; i += 100) {
    await step("counters", db.from("rate_limits").delete().in("bucket", names.slice(i, i + 100)));
  }
}

export type AccountDeletionMode = "delete" | "close";

/**
 * Whether "Delete my account" deletes the account outright or closes it here (finding 6).
 * Outright only for an account this product created that the previous application holds nothing
 * for; any account shared with it keeps its sign-in there, and is emptied and closed here instead.
 */
async function deletionMode(user: User): Promise<AccountDeletionMode> {
  if (!createdByThisProduct(user.app_metadata)) return "close";
  const profile = unwrapRows(await svc().from("profiles").select("created_at").eq("user_id", user.id), "load profile")[0];
  if (profile && isLegacyAccount(profile.created_at, user.created_at)) return "close";
  return (await hasLegacyFootprint(user.id)) ? "close" : "delete";
}

export type AccountDeletionPlan = {
  mode: AccountDeletionMode;
  /** What the confirmation screen says will happen, in plain English. */
  summary: string;
  details: string[];
};

const PLAN_TEXT: Record<AccountDeletionMode, Omit<AccountDeletionPlan, "mode">> = {
  delete: {
    summary: "This permanently deletes your Legiit Intelligence account and everything in it. This cannot be undone.",
    details: [
      "Your research, saved items, watchlists, drafts, daily briefs and settings are deleted.",
      "Your API keys stop working at once and are deleted.",
      "Your email address and password are removed. You can sign up again later, but you will start fresh.",
    ],
  },
  close: {
    summary: "This permanently deletes everything you have in Legiit Intelligence and closes your account here. This cannot be undone.",
    details: [
      "Your research, saved items, watchlists, drafts, daily briefs and settings are deleted.",
      "Your API keys stop working at once and are deleted.",
      "Your email address and password also work for another Legiit service, so they are not removed. To remove them, delete your account there.",
      "To use Legiit Intelligence again later, sign up with the same email address. You will start fresh.",
    ],
  },
};

/** What deleting this customer's account will do, for the confirmation screen. */
export async function accountDeletionPlan(actor: Actor): Promise<AccountDeletionPlan> {
  const { data, error } = await svc().auth.admin.getUserById(actor.userId);
  // When the account cannot be read, describe the careful outcome; deleteAccount decides again.
  const mode = error || !data.user ? "close" : await deletionMode(data.user);
  return { mode, ...PLAN_TEXT[mode] };
}

/**
 * Delete the signed-in customer's account: their data in this product and their API keys, then
 * either the account itself (created here, used nowhere else) or, for an account shared with the
 * previous application, a closed and emptied profile here while the sign-in stays. The password
 * must be typed again. Shared library rows stay.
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

    let mode = await deletionMode(user);
    await purgeCustomerData(user.id, email, d.now(), { keepProfile: mode === "close" });

    if (mode === "delete") {
      const removed = await svc().auth.admin.deleteUser(user.id);
      if (removed.error) {
        // Something outside this product still points at the account: it is never removed then.
        mode = "close";
        await logEvent("warn", "auth", "An account could not be deleted outright and was closed instead", { reason: authErrorLabel(removed.error) }, "account_closed_instead");
      }
    }
    if (mode === "close") await closeProfile(user.id);

    await signOutHere(db);
    const content = mode === "close" ? accountClosed() : accountDeleted();
    try {
      await sendAccountEmail(d, { to: email, userId: null, kind: mode === "close" ? "account_closed" : "account_deleted", content, redactRecipient: true });
    } catch {
      // The account is gone either way; the email is a courtesy.
    }
    await audit(null, mode === "close" ? "account.close" : "account.delete", null, { via: "self_service" });
    return { ok: true, redirectTo: loginPath({ notice: mode === "close" ? "account_closed" : "account_deleted" }) };
  } catch (err) {
    await logEvent("error", "auth", "Account step failed: delete account", { error: safeErrorText(err) }, "auth_step_failed");
    return fail("unavailable", "We could not finish deleting your account. Please try again in a moment.");
  }
}
