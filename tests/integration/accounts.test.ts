import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { combineChunks, createChunks, createServerClient, stringFromBase64URL, stringToBase64URL } from "@supabase/ssr";
import { createClient, type User } from "@supabase/supabase-js";
import { NextRequest, type NextFetchEvent } from "next/server";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  deleteAccountAction,
  forgotPasswordAction,
  resendEmailAction,
  resetPasswordAction,
  signInAction,
  signOutAction,
  signUpAction,
} from "@/app/(auth)/actions";
import { confirmEmailLinkAction } from "@/app/auth/confirm/actions";
import { saveEmailPreferencesAction } from "@/app/email/preferences/actions";
import { GET as unsubscribeGet, POST as unsubscribePost } from "@/app/email/unsubscribe/route";
import { findAccountByEmail } from "@/lib/auth/accounts";
import { actorFromUser, getSessionState, type Actor } from "@/lib/auth/actor";
import { isAdmin, setOperatorRole } from "@/lib/auth/admin";
import { actorFromApiKey, apiRateLimit, createApiKey, generateApiKey, listApiKeys, MAX_LIVE_API_KEYS, revokeApiKey } from "@/lib/auth/api-keys";
import { isApiError, type ApiError } from "@/lib/auth/errors";
import {
  CHECK_EMAIL_MESSAGE,
  accountDeletionPlan,
  confirmEmailLink,
  deleteAccount,
  passwordFormMode,
  requestPasswordReset,
  resendConfirmation,
  signIn,
  signOut,
  signUp,
  updatePassword,
  type FlowDeps,
} from "@/lib/auth/flows";
import { IDLE_FORM_STATE } from "@/lib/auth/form-state";
import { signEmailLink } from "@/lib/auth/links";
import { ensureProfile, ensureProfileForAccount, getProfile, updateProfile } from "@/lib/auth/profile";
import { sendEmail, type SendEmailResult } from "@/lib/email/send";
import { contentAlert, researchComplete } from "@/lib/email/templates";
import { applyUnsubscribe, signUnsubscribeToken, verifyUnsubscribeToken } from "@/lib/email/unsubscribe";
import { env } from "@/lib/env";
import { AUTH_LIMITS, buckets, peekLimit, takeLimit } from "@/lib/limits/rate";
import { allowanceMessage, checkAllowance, consumeAllowance, dailyLimit, refundAllowance } from "@/lib/limits/usage";
import { attachReferral, recordReferralVisit } from "@/lib/referrals/record";
import { getPolicy } from "@/lib/settings/store";
import type { Database } from "@/lib/supabase/database.types";
import { SESSION_COOKIE_NAME, isSessionCookieName, sessionCookieOptions } from "@/lib/supabase/server";
import { svc, type Db } from "@/lib/supabase/service";
import { proxy } from "@/proxy";

/**
 * Accounts and email against the local stack: real Supabase Auth (GoTrue), real Postgres with
 * row-level security, real Mailpit. Every account, address and counter created here carries a
 * random suffix and is removed afterwards by its exact name; nothing else in the shared database
 * is touched.
 *
 * The auth server limits password sign-ins and link checks per 5 minutes for the whole machine,
 * so this file keeps both low (about a dozen each per run).
 *
 * Each block names the finding of docs/build/reports/accounts-security-review.md it covers.
 */

// Client-address headers are trusted only on the platform (finding 13); the tests act as if on
// Vercel so every test can use its own visitor address.
process.env.VERCEL = "1";
// The server actions use the app-wide budget of password sign-ins and link checks (default 5 a
// minute); these tests make more than that in a minute, so the budget here is generous.
process.env.AUTH_PASSWORD_SIGNINS_PER_MINUTE = "100";
process.env.AUTH_LINK_VERIFICATIONS_PER_MINUTE = "100";

/**
 * A stand-in for the one thing these tests cannot have: a request running inside Next. Server
 * actions read the request's headers and cookies through `next/headers`; here those are a plain
 * cookie jar and a Headers object. Everything else is real.
 */
const browser = vi.hoisted(() => ({
  cookies: new Map<string, string>(),
  headers: new Headers(),
}));

vi.mock("next/headers", () => ({
  headers: async () => browser.headers,
  cookies: async () => ({
    get: (name: string) => (browser.cookies.has(name) ? { name, value: browser.cookies.get(name) ?? "" } : undefined),
    getAll: () => [...browser.cookies].map(([name, value]) => ({ name, value })),
    has: (name: string) => browser.cookies.has(name),
    set: (name: string, value: string, options?: { maxAge?: number }) => {
      if (value === "" || options?.maxAge === 0) browser.cookies.delete(name);
      else browser.cookies.set(name, value);
    },
    delete: (name: string) => browser.cookies.delete(name),
  }),
}));

/** Sign-ups can be switched off by an operator; tests switch them off for themselves only. */
const policyOverride = vi.hoisted(() => ({ signupsOpen: null as boolean | null }));

vi.mock("@/lib/settings/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/settings/store")>();
  return {
    ...actual,
    getPolicy: async (opts?: { fresh?: boolean }) => {
      const policy = await actual.getPolicy(opts);
      if (policyOverride.signupsOpen === null) return policy;
      return { ...policy, usage: { ...policy.usage, signupsOpen: policyOverride.signupsOpen } };
    },
  };
});

const suffix = Math.random().toString(36).slice(2, 10);
const SITE = env.siteUrl();
const MAILPIT = env.mailpitUrl();
const PASSWORD = `Kq7!vTz9-${suffix}`;
const NEW_PASSWORD = `Wm4#pLr8-${suffix}`;
/** The app-wide auth budgets of this file: its own buckets, so other runs never meet them. */
const SCOPE = `it-acc-${suffix}`;

const emails = new Set<string>();
const userIds = new Set<string>();
const ips = new Set<string>();
const apiKeyIds = new Set<string>();
const referralCodes = new Set<string>();
const extraBuckets = new Set<string>();
const eventIds = new Set<number>();
const providerCallIds = new Set<string>();
const topicIds = new Set<string>();
const adminEmailsBefore = process.env.ADMIN_EMAILS;
/** The kind of the one email this file sends wrongly on purpose; it names the operator event that records the refusal. */
const REFUSED_KIND = `it_refused_${suffix}`;

function testEmail(label: string): string {
  const email = `it-acc-${label}-${suffix}@example.test`;
  emails.add(email);
  return email;
}

/** A visitor address nobody else uses (documentation range), so the per-address limits start at zero. */
function testIp(): string {
  const part = () => Math.floor(Math.random() * 0xffff).toString(16);
  const ip = `2001:db8:${part()}:${part()}::1`;
  ips.add(ip);
  return ip;
}

/** A plain supabase-js client that keeps its session in memory. */
function memoryClient(fetchImpl?: typeof fetch): Db {
  return createClient<Database, "intel">(env.supabaseUrl(), env.supabaseAnonKey(), {
    db: { schema: "intel" },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    ...(fetchImpl ? { global: { fetch: fetchImpl } } : {}),
  });
}

/** The same client the application uses, with a Map in place of the browser's cookie jar. */
function cookieClient(jar: Map<string, string>): Db {
  return createServerClient<Database, "intel">(env.supabaseUrl(), env.supabaseAnonKey(), {
    db: { schema: "intel" },
    cookieOptions: sessionCookieOptions(),
    cookies: {
      getAll: () => [...jar].map(([name, value]) => ({ name, value })),
      setAll: (items) => {
        for (const { name, value, options } of items) {
          if (value === "" || options.maxAge === 0) jar.delete(name);
          else jar.set(name, value);
        }
      },
    },
  });
}

/** A client whose auth server always answers 429, and that counts how often it was asked. */
function busyClient(): { db: Db; calls: () => number } {
  let calls = 0;
  const db = memoryClient(async () => {
    calls += 1;
    return new Response(JSON.stringify({ code: "over_request_rate_limit", msg: "Request rate limit reached" }), { status: 429, headers: { "Content-Type": "application/json" } });
  });
  return { db, calls: () => calls };
}

function deps(client?: Db, extra: Partial<FlowDeps> = {}): Partial<FlowDeps> {
  return {
    minDurationMs: { signUp: 0, other: 0 },
    globalScope: SCOPE,
    authBudget: { passwordSignInsPerMinute: 100, linkVerificationsPerMinute: 100 },
    ...(client ? { sessionClient: async () => client } : {}),
    ...extra,
  };
}

type TestUser = { id: string; email: string; user: User };

async function createUser(label: string, opts: { confirmed?: boolean; password?: string; createdHere?: boolean } = {}): Promise<TestUser> {
  const email = testEmail(label);
  const { data, error } = await svc().auth.admin.createUser({
    email,
    password: opts.password ?? PASSWORD,
    email_confirm: opts.confirmed ?? true,
    ...(opts.createdHere ? { app_metadata: { li_origin: "intel" } } : {}),
  });
  if (error || !data.user) throw new Error(`could not create test user ${label}: ${error?.message ?? "no user"}`);
  userIds.add(data.user.id);
  return { id: data.user.id, email, user: data.user };
}

function sessionActor(user: TestUser, overrides: Partial<Actor> = {}): Actor {
  return { userId: user.id, email: user.email, emailVerified: true, isAdmin: false, via: "session", scopes: ["*"], db: svc(), ...overrides };
}

/** A one-time sign-in token for an existing account, made with the admin API (one link check). */
async function magicToken(email: string): Promise<string> {
  const { data, error } = await svc().auth.admin.generateLink({ type: "magiclink", email });
  if (error || !data.properties) throw new Error(`could not create a sign-in link: ${error?.message ?? "no link"}`);
  return data.properties.hashed_token;
}

/** A signed-in cookie jar for an account. */
async function signedInJar(email: string): Promise<Map<string, string>> {
  const jar = new Map<string, string>();
  const { error } = await cookieClient(jar).auth.verifyOtp({ token_hash: await magicToken(email), type: "magiclink" });
  if (error) throw new Error(`could not sign in: ${error.message}`);
  return jar;
}

async function accountOf(userId: string): Promise<User | null> {
  const { data } = await svc().auth.admin.getUserById(userId);
  return data.user ?? null;
}

async function count(table: "profiles" | "email_preferences" | "api_keys" | "watchlists" | "user_roles" | "email_log", column: string, value: string): Promise<number> {
  const result = await svc().from(table).select("*", { count: "exact", head: true }).eq(column, value);
  if (result.error) throw new Error(`count ${table}: ${result.error.message}`);
  return result.count ?? 0;
}

// --- Mailpit -------------------------------------------------------------------------------

type MailSummary = { ID: string; Subject: string; To: { Address: string }[] };
type MailFull = { ID: string; Subject: string; HTML: string; Text: string };

async function mailsTo(address: string): Promise<MailSummary[]> {
  const response = await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:"${address}"`)}&limit=50`);
  const body = (await response.json()) as { messages?: MailSummary[] };
  return (body.messages ?? []).filter((mail) => mail.To.some((to) => to.Address.toLowerCase() === address.toLowerCase()));
}

async function mailsWith(address: string, subjectPart: string): Promise<MailSummary[]> {
  return (await mailsTo(address)).filter((mail) => mail.Subject.includes(subjectPart));
}

async function readMail(id: string): Promise<MailFull> {
  const response = await fetch(`${MAILPIT}/api/v1/message/${id}`);
  return (await response.json()) as MailFull;
}

async function mailHeaders(id: string): Promise<Record<string, string[]>> {
  const response = await fetch(`${MAILPIT}/api/v1/message/${id}/headers`);
  return (await response.json()) as Record<string, string[]>;
}

/** The newest email to an address whose subject contains the text. Mailpit lists newest first. */
async function latestMail(address: string, subjectPart: string): Promise<MailFull> {
  for (let attempt = 0; attempt < 25; attempt += 1) {
    const [first] = await mailsWith(address, subjectPart);
    if (first) return readMail(first.ID);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`no email with "${subjectPart}" arrived for ${address}`);
}

/** The parameters of our own /auth/confirm link inside an email's text version. */
function linkParamsIn(text: string): Record<string, string> {
  const link = (text.match(/https?:\/\/\S+/g) ?? []).map((raw) => new URL(raw)).find((url) => url.pathname === "/auth/confirm");
  if (!link) throw new Error("the email has no confirmation link");
  return Object.fromEntries(link.searchParams.entries());
}

const SUBJECT = {
  confirm: "Confirm your email",
  already: "You already have",
  noAccount: "No Legiit Intelligence account",
  reset: "Choose a new password",
  welcome: "Welcome to",
  reopen: "Start using",
  closed: "has been closed",
  deleted: "has been deleted",
};

// --- REST (PostgREST) as a customer --------------------------------------------------------

type RestResult = { status: number; body: unknown };

async function rest(path: string, token: string, init: { method?: string; body?: unknown; prefer?: string } = {}): Promise<RestResult> {
  const response = await fetch(`${env.supabaseUrl()}/rest/v1/${path}`, {
    method: init.method ?? "GET",
    headers: {
      apikey: env.supabaseAnonKey(),
      Authorization: `Bearer ${token}`,
      "Accept-Profile": "intel",
      "Content-Profile": "intel",
      "Content-Type": "application/json",
      ...(init.prefer ? { Prefer: init.prefer } : {}),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: response.status, body };
}

function rowsOf(result: RestResult): Record<string, unknown>[] {
  return Array.isArray(result.body) ? (result.body as Record<string, unknown>[]) : [];
}

/** Either refused outright, or answered with no rows at all. */
function readNothing(result: RestResult): boolean {
  return result.status >= 400 || (Array.isArray(result.body) && result.body.length === 0);
}

async function apiFailure(run: () => Promise<unknown>): Promise<ApiError> {
  try {
    await run();
  } catch (err) {
    if (isApiError(err)) return err;
    throw err;
  }
  throw new Error("expected the request to be refused");
}

function apiRequest(headers: Record<string, string>, ip?: string): Request {
  return new Request("https://intel.example.test/api/v1/library", { headers: { ...headers, ...(ip ? { "x-vercel-forwarded-for": ip } : {}) } });
}

// --- A stand-in browser for server actions -----------------------------------------------------

/** A new browser (no cookies) at a visitor address. */
function openBrowser(ip: string): void {
  browser.cookies.clear();
  browser.headers = new Headers({ "x-vercel-forwarded-for": ip, "user-agent": "accounts-test" });
}

function formOf(fields: Record<string, string>): FormData {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.set(name, value);
  return form;
}

/** Where a server action redirected to (`redirect()` throws to leave the function). */
async function redirectOf(run: () => unknown): Promise<string> {
  let result: unknown;
  try {
    result = await run();
  } catch (err) {
    const digest = typeof err === "object" && err !== null && "digest" in err ? String(err.digest) : "";
    const parts = digest.split(";");
    if (parts[0] === "NEXT_REDIRECT" && parts.length >= 5) return parts.slice(2, -2).join(";");
    throw err;
  }
  throw new Error(`expected a redirect, got ${JSON.stringify(result)}`);
}

function linkFor(tokenHash: string): Record<string, string> {
  return Object.fromEntries(new URL(signEmailLink({ tokenHash, type: "recovery", intent: "reset" }, new Date())).searchParams.entries());
}

// --- Cleanup -------------------------------------------------------------------------------

afterAll(async () => {
  policyOverride.signupsOpen = null;
  if (adminEmailsBefore === undefined) delete process.env.ADMIN_EMAILS;
  else process.env.ADMIN_EMAILS = adminEmailsBefore;

  const db = svc();
  // Accounts created through the flows are found by their address, read-only.
  for (const email of emails) {
    const account = await findAccountByEmail(email);
    if (account) userIds.add(account.userId);
  }

  const ids = [...userIds];
  const mine = [...emails];
  if (ids.length > 0) {
    await db.from("audit_log").delete().in("actor_user_id", ids);
    await db.from("audit_log").delete().in("target", ids);
    await db.from("email_log").delete().in("user_id", ids);
  }
  if (mine.length > 0) await db.from("email_log").delete().in("to_email", mine);

  const counters: string[] = [...extraBuckets];
  for (const ip of ips) {
    counters.push(
      buckets.signUpIp(ip),
      buckets.signInIp(ip),
      buckets.forgotIp(ip),
      buckets.resendIp(ip),
      buckets.confirmIp(ip),
      buckets.unsubscribeInvalidIp(ip),
      buckets.referralVisitIp(ip),
      buckets.apiBadKeyIp(ip),
    );
    for (const email of mine) counters.push(buckets.signInEmailNetwork(email, ip));
  }
  for (const email of mine) {
    counters.push(buckets.signUpEmail(email), buckets.signInEmail(email), buckets.forgotEmail(email), buckets.resendEmail(email), buckets.mailTo(email));
  }
  for (const id of ids) counters.push(buckets.apiAccount(id), buckets.apiKeyCreate(id), buckets.passwordCheck(id), buckets.passwordUpdate(id), buckets.usage("research", id), buckets.usage("deepResearch", id));
  for (const id of apiKeyIds) counters.push(buckets.apiKey(id));
  counters.push(buckets.signInAll(SCOPE), buckets.verifyAll(SCOPE));
  for (let i = 0; i < counters.length; i += 50) await db.from("rate_limits").delete().in("bucket", counters.slice(i, i + 50));
  for (const code of referralCodes) await db.from("referral_visits").delete().eq("code", code);
  await db.from("system_events").delete().eq("code", "email_invalid").eq("message", `Refused to send an email of kind ${REFUSED_KIND}`);
  if (eventIds.size > 0) await db.from("system_events").delete().in("id", [...eventIds]);
  if (providerCallIds.size > 0) await db.from("provider_calls").delete().in("id", [...providerCallIds]);
  if (topicIds.size > 0) await db.from("topics").delete().in("id", [...topicIds]);

  // Deleting the account removes its profile, preferences, keys, roles, referrals and research (foreign keys).
  for (const id of ids) await db.auth.admin.deleteUser(id);

  const messageIds: string[] = [];
  for (const email of mine) messageIds.push(...(await mailsTo(email)).map((mail) => mail.ID));
  if (messageIds.length > 0) {
    await fetch(`${MAILPIT}/api/v1/messages`, { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ IDs: messageIds }) });
  }
});

// -------------------------------------------------------------------------------------------

describe("sign-up asks for no password, and the address is proven before one is chosen (findings 1 and 15)", () => {
  const email = testEmail("signup");
  const ip = testIp();
  const jar = new Map<string, string>();
  let userId = "";
  let link: Record<string, string> = {};

  it("creates the account with a password nobody knows and sends the signed link inside the request", async () => {
    const result = await signUp({ email: email.toUpperCase(), firstName: "Ada" }, { ip }, deps());
    expect(result).toEqual({ ok: true, message: CHECK_EMAIL_MESSAGE });

    const account = await findAccountByEmail(email);
    expect(account).toMatchObject({ emailConfirmed: false, choosePassword: true, createdHere: true, hasProfile: true });
    userId = account?.userId ?? "";
    const user = await accountOf(userId);
    expect(user?.app_metadata).toMatchObject({ li_choose_password: true, li_origin: "intel" });
    // The name lives in this product's profile only, never in the shared account's metadata.
    expect(user?.user_metadata ?? {}).not.toHaveProperty("display_name");
    expect((await svc().from("profiles").select("display_name").eq("user_id", userId).single()).data?.display_name).toBe("Ada");

    // Sent and logged before the answer came back: nothing is left for after the response.
    const log = await svc().from("email_log").select("kind, status").eq("user_id", userId);
    expect(log.data).toEqual([{ kind: "confirm_email", status: "sent" }]);
    const mail = await latestMail(email, SUBJECT.confirm);
    link = linkParamsIn(mail.Text);
    expect(link).toMatchObject({ type: "signup", intent: "confirm" });
    expect(link.sig).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(mail.Text).not.toContain("Ada");
  });

  it("does not let anyone sign in before the owner has chosen a password", async () => {
    const attempt = await signIn({ email, password: PASSWORD }, { ip }, deps(memoryClient()));
    expect(attempt).toMatchObject({ ok: false, code: "invalid_credentials", message: "Email or password is incorrect." });
  });

  it("refuses a link that is not ours without asking the auth server (finding 4)", async () => {
    let asked = 0;
    const spy = deps(undefined, {
      sessionClient: async () => {
        asked += 1;
        return memoryClient();
      },
    });
    for (const params of [
      { ...link, sig: `${(link.sig ?? "").slice(0, -2)}AA` },
      { ...link, type: "magiclink" },
      { ...link, next: "/admin" },
      { ...link, exp: String(Number(link.exp) + 600) },
      { token_hash: link.token_hash ?? "", type: "signup" },
    ]) {
      expect(await confirmEmailLink(params, { ip }, spy)).toMatchObject({ ok: false, code: "invalid" });
    }
    expect(asked).toBe(0);
    expect((await accountOf(userId))?.email_confirmed_at ?? null).toBeNull();
  });

  it("confirms on the button press only, then asks for a password before the account can be used", async () => {
    const confirmed = await confirmEmailLink(link, { ip }, deps(cookieClient(jar)));
    expect(confirmed).toEqual({ ok: true, intent: "confirm", userId, redirectTo: "/reset-password" });
    expect((await accountOf(userId))?.email_confirmed_at).toBeTruthy();
    expect([...jar.keys()].some(isSessionCookieName)).toBe(true);

    // The session exists, but the product treats it as "choose your password" until then.
    browser.cookies = new Map(jar);
    expect((await getSessionState()).status).toBe("choose_password");
    expect(await passwordFormMode(new Date())).toEqual({ mode: "choose", email });

    // The same link works once.
    expect(await confirmEmailLink(link, { ip }, deps(memoryClient()))).toMatchObject({ ok: false, code: "expired" });
  });

  it("on choosing the password through the link, switches off API keys and ends every other session", async () => {
    // Whoever might have used the account before its owner proved the address.
    const owner = await accountOf(userId);
    if (!owner) throw new Error("account missing");
    const planted = await createApiKey(sessionActor({ id: userId, email, user: owner }), { name: "Planted", scopes: ["read"] });
    expect(planted.ok).toBe(true);
    if (!planted.ok) return;
    apiKeyIds.add(planted.apiKey.id);
    const otherJar = await signedInJar(email);
    expect((await cookieClient(otherJar).auth.getUser()).data.user?.id).toBe(userId);

    expect(await updatePassword({ password: "short" }, { ip }, deps(cookieClient(jar)))).toMatchObject({ ok: false, code: "invalid" });
    const chosen = await updatePassword({ password: NEW_PASSWORD, next: "/research/1" }, { ip }, deps(cookieClient(jar)));
    expect(chosen).toEqual({ ok: true, redirectTo: "/research/1" });

    expect((await accountOf(userId))?.app_metadata).not.toHaveProperty("li_choose_password");
    expect((await svc().from("api_keys").select("revoked_at").eq("id", planted.apiKey.id).single()).data?.revoked_at).toBeTruthy();
    expect((await apiFailure(() => actorFromApiKey(apiRequest({ authorization: `Bearer ${planted.key}` }, testIp()), "read"))).status).toBe(401);
    expect((await cookieClient(otherJar).auth.getUser()).data.user).toBeNull();
    // This browser stays signed in and the account is now usable.
    expect((await cookieClient(jar).auth.getUser()).data.user?.id).toBe(userId);
    browser.cookies = new Map(jar);
    expect((await getSessionState()).status).toBe("signed_in");
    const audit = await svc().from("audit_log").select("action").eq("actor_user_id", userId).in("action", ["account.signup", "account.confirm", "account.password_change", "api_key.revoke_all"]);
    expect(new Set(audit.data?.map((row) => row.action))).toEqual(new Set(["account.signup", "account.confirm", "account.password_change", "api_key.revoke_all"]));
  });

  it("tells the visitor when an essential email could not be sent, so they can try again", async () => {
    const failing = async (): Promise<SendEmailResult> => ({ status: "failed", error: "provider down" });
    const result = await signUp({ email: testEmail("signup-mailfail") }, { ip: testIp() }, deps(undefined, { sendEmail: failing }));
    expect(result).toEqual({ ok: false, code: "email_failed", message: "We could not send the email just now. Please try again in a minute." });
  });
});

describe("one answer for every address, and looking an address up changes nothing (findings 3 and 11)", () => {
  it("answers sign-up, resend and forgot-password identically and tells only the mailbox", async () => {
    const registered = await createUser("enum-registered", { createdHere: true });
    await ensureProfileForAccount(registered.id);
    const ip = testIp();

    // An outstanding password link of the registered account.
    expect(await requestPasswordReset({ email: registered.email }, { ip }, deps())).toEqual({ ok: true, message: CHECK_EMAIL_MESSAGE });
    const outstanding = linkParamsIn((await latestMail(registered.email, SUBJECT.reset)).Text);
    expect(outstanding).toMatchObject({ type: "recovery", intent: "reset" });

    const flows = { signUp, resendConfirmation, requestPasswordReset } as const;
    for (const [name, run] of Object.entries(flows)) {
      const unknown = testEmail(`enum-unknown-${name.toLowerCase()}`);
      const forRegistered = await run({ email: registered.email }, { ip }, deps());
      const forUnknown = await run({ email: unknown }, { ip }, deps());
      expect(forRegistered, name).toEqual(forUnknown);
      expect(forRegistered, name).toEqual({ ok: true, message: CHECK_EMAIL_MESSAGE });
      if (name === "signUp") {
        // Sign-up for an address without an account creates it and asks the mailbox to confirm.
        expect(await findAccountByEmail(unknown)).toMatchObject({ emailConfirmed: false, choosePassword: true });
        expect(await mailsWith(unknown, SUBJECT.confirm)).toHaveLength(1);
      } else {
        // The others create nothing and tell the mailbox there is no account.
        expect(await findAccountByEmail(unknown), name).toBeNull();
        expect(await mailsWith(unknown, SUBJECT.noAccount), name).toHaveLength(1);
      }
    }

    // The registered mailbox hears "you already have an account", without a token.
    expect((await latestMail(registered.email, SUBJECT.already)).Text).not.toContain("token_hash");

    // Asking for a password email again replaces the earlier link: only the newest works.
    const newest = linkParamsIn((await latestMail(registered.email, SUBJECT.reset)).Text);
    expect(newest.token_hash).not.toBe(outstanding.token_hash);
    // Sign-up and resend only look the address up: the newest password link survives them.
    expect(await signUp({ email: registered.email }, { ip }, deps())).toEqual({ ok: true, message: CHECK_EMAIL_MESSAGE });
    expect(await resendConfirmation({ email: registered.email }, { ip }, deps())).toEqual({ ok: true, message: CHECK_EMAIL_MESSAGE });
    expect(await confirmEmailLink(outstanding, { ip }, deps(memoryClient()))).toMatchObject({ ok: false, code: "expired" });
    const jar = new Map<string, string>();
    expect(await confirmEmailLink(newest, { ip }, deps(cookieClient(jar)))).toMatchObject({ ok: true, intent: "reset", redirectTo: "/reset-password" });
  });

  it("takes at least the same time whether or not the address has an account (finding 3)", async () => {
    const registered = await createUser("timing", { createdHere: true });
    await ensureProfileForAccount(registered.id);
    const floor = { minDurationMs: { signUp: 0, other: 600 } };
    for (const email of [registered.email, testEmail("timing-unknown")]) {
      const started = performance.now();
      expect(await requestPasswordReset({ email }, { ip: testIp() }, deps(undefined, floor))).toEqual({ ok: true, message: CHECK_EMAIL_MESSAGE });
      // Either answer waits for the same floor, which is longer than the work itself takes here.
      expect(performance.now() - started, email).toBeGreaterThanOrEqual(590);
    }
  });

  it("caps the account emails one address can receive in a day (finding 11)", async () => {
    const target = testEmail("mailcap");
    const limits = { ...AUTH_LIMITS, mailPerRecipient: { limit: 2, windowSeconds: 86_400 } };
    const ip = testIp();
    expect(await resendConfirmation({ email: target }, { ip }, deps(undefined, { limits }))).toMatchObject({ ok: true });
    expect(await requestPasswordReset({ email: target }, { ip }, deps(undefined, { limits }))).toMatchObject({ ok: true });
    expect(await signUp({ email: target }, { ip }, deps(undefined, { limits }))).toMatchObject({ ok: false, code: "rate_limited" });
    expect(await mailsTo(target)).toHaveLength(2);
    expect(await findAccountByEmail(target)).toBeNull();
  });

  it("refuses invalid input before anything is sent or counted", async () => {
    const ip = testIp();
    for (const input of [{}, { email: "" }, { email: "not-an-email" }, { email: "a@b.c", firstName: "<script>" }]) {
      expect(await signUp(input, { ip }, deps())).toMatchObject({ ok: false, code: "invalid" });
    }
    expect((await peekLimit(buckets.signUpIp(ip), { limit: 5, windowSeconds: 3600 })).used).toBe(0);
  });
});

describe("password sign-in (findings 4, 5 and 12)", () => {
  it("locks one network out of one account without locking out its owner elsewhere", async () => {
    const user = await createUser("lockout");
    await ensureProfileForAccount(user.id);
    const limits = { ...AUTH_LIMITS, signInPerEmailNetwork: { limit: 2, windowSeconds: 900 } };
    const attacker = testIp();
    const owner = testIp();
    for (let i = 0; i < 2; i += 1) {
      expect(await signIn({ email: user.email, password: "wrong-password-1" }, { ip: attacker }, deps(memoryClient(), { limits }))).toMatchObject({ ok: false, code: "invalid_credentials" });
    }
    expect(await signIn({ email: user.email, password: PASSWORD }, { ip: attacker }, deps(memoryClient(), { limits }))).toMatchObject({ ok: false, code: "rate_limited" });
    expect(await signIn({ email: user.email, password: PASSWORD, next: "/today" }, { ip: owner }, deps(memoryClient(), { limits }))).toMatchObject({ ok: true, userId: user.id, redirectTo: "/today" });
  });

  it("says 'busy' when the auth server is over its limit, never 'wrong password' or 'expired'", async () => {
    const busy = busyClient();
    const ip = testIp();
    const user = await createUser("busy");
    expect(await signIn({ email: user.email, password: PASSWORD }, { ip }, deps(busy.db))).toMatchObject({ ok: false, code: "busy", message: "We're busy, please try again in a minute." });
    expect(busy.calls()).toBeGreaterThan(0);
    expect(await confirmEmailLink(linkFor(`busy_${suffix}_0123456789abcdef`), { ip }, deps(busy.db))).toMatchObject({ ok: false, code: "busy" });
  });

  it("keeps the app's own calls below the auth server's budget, before calling it", async () => {
    const busy = busyClient();
    const scope = `${SCOPE}-cap`;
    extraBuckets.add(buckets.signInAll(scope));
    extraBuckets.add(buckets.verifyAll(scope));
    const capped = deps(busy.db, { globalScope: scope, authBudget: { passwordSignInsPerMinute: 0, linkVerificationsPerMinute: 0 } });
    const user = await createUser("cap");
    expect(await signIn({ email: user.email, password: PASSWORD }, { ip: testIp() }, capped)).toMatchObject({ ok: false, code: "busy" });
    expect(await confirmEmailLink(linkFor(`cap_${suffix}_0123456789abcdef`), { ip: testIp() }, capped)).toMatchObject({ ok: false, code: "busy" });
    expect(busy.calls()).toBe(0);
  });

  it("applies the sign-up switch and limit when an account without a profile here first signs in (finding 5)", async () => {
    // An account of the previous application: it exists, but has never used this product.
    const legacy = await createUser("first-signin");
    const ip = testIp();
    policyOverride.signupsOpen = false;
    try {
      expect(await signIn({ email: legacy.email, password: PASSWORD }, { ip }, deps(memoryClient()))).toMatchObject({ ok: false, code: "signups_closed" });
      expect(await count("profiles", "user_id", legacy.id)).toBe(0);
    } finally {
      policyOverride.signupsOpen = null;
    }
    expect(await signIn({ email: legacy.email, password: PASSWORD }, { ip }, deps(memoryClient()))).toMatchObject({ ok: true, userId: legacy.id, redirectTo: "/welcome" });
    expect(await count("profiles", "user_id", legacy.id)).toBe(1);
    // Not created by this product, so no welcome email.
    expect(await mailsWith(legacy.email, SUBJECT.welcome)).toHaveLength(0);
  });
});

describe("a password email for an account that has not used this product yet", () => {
  it("shows the password form after the button press, and admits the account only when the password is chosen", async () => {
    // An account of the other Legiit service: confirmed, with a password, but no profile here.
    const legacy = await createUser("newcomer-reset");
    const ip = testIp();
    expect(await requestPasswordReset({ email: legacy.email }, { ip }, deps())).toEqual({ ok: true, message: CHECK_EMAIL_MESSAGE });
    const link = linkParamsIn((await latestMail(legacy.email, SUBJECT.reset)).Text);
    expect(link).toMatchObject({ type: "recovery", intent: "reset" });
    const jar = new Map<string, string>();
    expect(await confirmEmailLink(link, { ip }, deps(cookieClient(jar)))).toMatchObject({ ok: true, intent: "reset", redirectTo: "/reset-password" });

    // Not a customer of this product yet, so nothing treats the session as signed in, but the
    // link it just used lets it choose a new password (a recovery session counts as link proof).
    browser.cookies = new Map(jar);
    expect((await getSessionState()).status).toBe("signed_out");
    expect(await passwordFormMode(new Date())).toEqual({ mode: "reset", email: legacy.email });
    expect(await count("profiles", "user_id", legacy.id)).toBe(0);

    expect(await updatePassword({ password: NEW_PASSWORD }, { ip }, deps(cookieClient(jar)))).toEqual({ ok: true, redirectTo: "/welcome" });
    expect(await count("profiles", "user_id", legacy.id)).toBe(1);
    browser.cookies = new Map(jar);
    expect((await getSessionState()).status).toBe("signed_in");
  });
});

describe("customers cannot change their own rows behind the application (finding 5)", () => {
  it("has no write grants for signed-in customers, and the database checks profile text", async () => {
    const user = await createUser("grants");
    await ensureProfileForAccount(user.id);
    const client = memoryClient();
    expect((await client.auth.verifyOtp({ token_hash: await magicToken(user.email), type: "magiclink" })).error).toBeNull();
    const token = (await client.auth.getSession()).data.session?.access_token ?? "";

    expect((await rest(`profiles?user_id=eq.${user.id}`, token, { method: "PATCH", body: { display_name: "x".repeat(5000) } })).status).toBeGreaterThanOrEqual(400);
    expect((await rest(`email_preferences?user_id=eq.${user.id}`, token, { method: "PATCH", body: { unsubscribed_all: true } })).status).toBeGreaterThanOrEqual(400);
    expect(rowsOf(await rest("profiles?select=user_id", token)).map((row) => row.user_id)).toEqual([user.id]);
    // The account functions are for the server only.
    for (const fn of ["account_by_email", "account_state", "legacy_footprint", "purge_rate_limits", "close_profile", "reopen_profile", "record_referral_visit"]) {
      expect((await rest(`rpc/${fn}`, token, { method: "POST", body: {} })).status, fn).toBeGreaterThanOrEqual(400);
    }

    const db = svc();
    for (const patchBody of [{ display_name: "x".repeat(81) }, { display_name: "Ada\u0007" }, { business_context: "x".repeat(8001) }, { timezone: "Europe/London; drop" }]) {
      const result = await db.from("profiles").update(patchBody).eq("user_id", user.id);
      expect(result.error?.code, JSON.stringify(Object.keys(patchBody))).toBe("23514");
    }
    expect((await db.from("profiles").update({ display_name: "Ada", timezone: "Europe/London" }).eq("user_id", user.id)).error).toBeNull();
  });
});

describe("operator access (finding 2)", () => {
  it("needs a granted role AND a listed, confirmed address, and nothing grants it on its own", async () => {
    const listed = await createUser("admin");
    const unconfirmed = await createUser("admin-pending", { confirmed: false });
    await ensureProfileForAccount(listed.id);
    process.env.ADMIN_EMAILS = [adminEmailsBefore ?? "", listed.email.toUpperCase(), unconfirmed.email].filter(Boolean).join(", ");

    // Listed and signed in: still not an operator, and signing in granted nothing.
    browser.cookies = await signedInJar(listed.email);
    const before = await getSessionState();
    expect(before.status).toBe("signed_in");
    expect(before.status === "signed_in" && before.actor.isAdmin).toBe(false);
    expect(await count("user_roles", "user_id", listed.id)).toBe(0);
    expect(await isAdmin(listed.id)).toBe(false);

    // Granted with the script (audited, prints one word).
    const granted = execFileSync("npx", ["tsx", "--conditions=react-server", "scripts/admin/grant-operator.ts", "grant", listed.email], { encoding: "utf8", env: process.env }).trim();
    expect(granted).toBe("granted");
    expect(await isAdmin(listed.id)).toBe(true);
    expect(await setOperatorRole(unconfirmed.email, "grant")).toBe("granted");
    expect(await isAdmin(unconfirmed.id)).toBe(false);
    expect(await setOperatorRole(`nobody-${suffix}@example.test`, "grant")).toBe("no_such_account");

    // Taking the address off the list ends access at once, role or not.
    process.env.ADMIN_EMAILS = adminEmailsBefore ?? "";
    expect(await isAdmin(listed.id)).toBe(false);
    process.env.ADMIN_EMAILS = listed.email;
    expect(await isAdmin(listed.id)).toBe(true);
    expect(await setOperatorRole(listed.email, "revoke")).toBe("revoked");
    expect(await isAdmin(listed.id)).toBe(false);

    const audit = await svc().from("audit_log").select("action, detail").eq("target", listed.id).in("action", ["admin.grant", "admin.revoke"]).order("created_at");
    expect(audit.data?.map((row) => row.action)).toEqual(["admin.grant", "admin.revoke"]);
    expect(JSON.stringify(audit.data)).not.toContain(listed.email);
  });
});

describe("profiles", () => {
  it("creates exactly one profile and one preferences row, however often and however concurrently", async () => {
    const user = await createUser("profile");
    const actor = sessionActor(user);
    expect(await getProfile(actor)).toBeNull();

    const results = await Promise.all([ensureProfile(actor), ensureProfile(actor), ensureProfile(actor), ensureProfile(actor)]);
    expect(new Set(results.map((profile) => profile.user_id))).toEqual(new Set([user.id]));
    expect(new Set(results.map((profile) => profile.referral_code)).size).toBe(1);
    expect(results[0]?.referral_code).toMatch(/^[A-Z2-9]{8}$/);
    expect(await count("profiles", "user_id", user.id)).toBe(1);
    expect(await count("email_preferences", "user_id", user.id)).toBe(1);

    const saved = await updateProfile(actor, {
      display_name: "  Ada Lovelace ",
      business_context: "x".repeat(2000),
      x_handle: "@ada_l",
      timezone: "Europe/London",
      theme: "dark",
      onboarding_status: "completed",
    });
    expect(saved).toMatchObject({ ok: true, profile: { display_name: "Ada Lovelace", x_handle: "ada_l", timezone: "Europe/London", theme: "dark", onboarding_status: "completed" } });
    await svc().from("email_preferences").update({ digest: "weekly" }).eq("user_id", user.id);

    const again = await ensureProfile(actor);
    expect(again.display_name).toBe("Ada Lovelace");
    expect(again.referral_code).toBe(results[0]?.referral_code);
    expect((await svc().from("email_preferences").select("digest").eq("user_id", user.id).single()).data?.digest).toBe("weekly");
    expect(await count("profiles", "user_id", user.id)).toBe(1);
  });

  it("validates every change and never lets a customer set fields they do not own", async () => {
    const user = await createUser("profile-rules");
    const actor = sessionActor(user);
    await ensureProfile(actor);
    expect(await updateProfile(actor, { business_context: "x".repeat(2001) })).toMatchObject({ ok: false, code: "invalid" });
    expect(await updateProfile(actor, { x_handle: "not a handle!" })).toMatchObject({ ok: false, code: "invalid" });
    expect(await updateProfile(actor, { timezone: "Mars/Olympus" })).toMatchObject({ ok: false, code: "invalid" });
    for (const forbidden of [{ referral_code: "AAAAAAAA" }, { user_id: "00000000-0000-0000-0000-000000000000" }, { referred_by: user.id }, { welcome_email_sent_at: null }]) {
      expect(await updateProfile(actor, forbidden)).toMatchObject({ ok: false, code: "invalid" });
    }
    expect(await updateProfile(sessionActor(user, { via: "api_key", scopes: ["read"] }), { theme: "dark" })).toMatchObject({ ok: false, code: "forbidden" });
    expect(await updateProfile(actor, { display_name: "", x_handle: "" })).toMatchObject({ ok: true, profile: { display_name: null, x_handle: null } });
  });
});

describe("API keys (finding 10)", () => {
  let owner: TestUser;
  let actor: Actor;
  let key = "";
  let keyId = "";

  it("creates a key that is shown once and stored only as a hash", async () => {
    owner = await createUser("keys");
    actor = sessionActor(owner);
    expect(await createApiKey(sessionActor(owner, { emailVerified: false }), { name: "x", scopes: ["read"] })).toMatchObject({ ok: false, code: "email_unverified" });
    expect(await createApiKey(actor, { name: "x", scopes: ["admin"] })).toMatchObject({ ok: false, code: "invalid" });

    const created = await createApiKey(actor, { name: "  CI pipeline ", scopes: ["read"] });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    key = created.key;
    keyId = created.apiKey.id;
    apiKeyIds.add(keyId);
    expect(created.apiKey).toMatchObject({ name: "CI pipeline", prefix: key.slice(0, 11), scopes: ["read"], revokedAt: null });
    const stored = await svc().from("api_keys").select("*").eq("id", keyId).single();
    expect(stored.data?.key_hash).toBe(createHash("sha256").update(key).digest("hex"));
    expect(JSON.stringify(await listApiKeys(actor))).not.toContain(key.slice(12));
  });

  it("accepts the key with the right permission and refuses everything else", async () => {
    const viaBearer = await actorFromApiKey(apiRequest({ authorization: `Bearer ${key}` }, testIp()), "read");
    expect(viaBearer).toMatchObject({ userId: owner.id, via: "api_key", scopes: ["read"], isAdmin: false });
    expect(apiRateLimit(viaBearer)?.limit).toBeGreaterThan(0);
    expect((await apiFailure(() => actorFromApiKey(apiRequest({ authorization: `Bearer ${key}` }, testIp()), "research"))).status).toBe(403);
    const refused: Record<string, string>[] = [{}, { authorization: "Bearer nonsense" }, { authorization: `Bearer ${generateApiKey().key}` }, { "x-api-key": "' OR 1=1 --" }];
    for (const headers of refused) {
      expect((await apiFailure(() => actorFromApiKey(apiRequest(headers, testIp()), "read"))).status).toBe(401);
    }
  });

  it("counts requests per account, so more keys do not mean more requests", async () => {
    const second = await createApiKey(actor, { name: "Second", scopes: ["read"] });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    apiKeyIds.add(second.apiKey.id);
    const limit = (await getPolicy({ fresh: true })).usage.apiRequestsPerMinute;
    const intoMinute = Date.now() % 60_000;
    if (intoMinute > 55_000) await new Promise((resolve) => setTimeout(resolve, 60_500 - intoMinute));
    await takeLimit(buckets.apiAccount(owner.id), { limit: limit * 2, windowSeconds: 60, cost: limit });
    for (const k of [key, second.key]) {
      const limited = await apiFailure(() => actorFromApiKey(apiRequest({ authorization: `Bearer ${k}` }, testIp()), "read"));
      expect(limited.status).toBe(429);
      expect(limited.retryAfterSeconds).toBeLessThanOrEqual(60);
    }
    await svc().from("rate_limits").delete().eq("bucket", buckets.apiAccount(owner.id));
    expect(await revokeApiKey(actor, second.apiKey.id)).toEqual({ ok: true });
  });

  it("limits failed keys per address and key creation per account", async () => {
    const ip = testIp();
    await takeLimit(buckets.apiBadKeyIp(ip), { ...AUTH_LIMITS.apiBadKeyPerIp, cost: AUTH_LIMITS.apiBadKeyPerIp.limit });
    expect((await apiFailure(() => actorFromApiKey(apiRequest({ authorization: `Bearer ${generateApiKey().key}` }, ip), "read"))).status).toBe(429);
    // A valid key from the same address still works.
    expect((await actorFromApiKey(apiRequest({ authorization: `Bearer ${key}` }, ip), "read")).userId).toBe(owner.id);

    const maker = await createUser("keys-maker");
    await takeLimit(buckets.apiKeyCreate(maker.id), { ...AUTH_LIMITS.apiKeyCreatePerUser, cost: AUTH_LIMITS.apiKeyCreatePerUser.limit });
    expect(await createApiKey(sessionActor(maker), { name: "One more", scopes: ["read"] })).toMatchObject({ ok: false, code: "rate_limited" });
    expect(await count("api_keys", "user_id", maker.id)).toBe(0);
  });

  it("stops at ten live keys, and revoking is immediate and only for the owner", async () => {
    const stranger = await createUser("keys-stranger");
    expect(await revokeApiKey(sessionActor(stranger), keyId)).toMatchObject({ ok: false, code: "not_found" });
    const live = (await listApiKeys(actor)).filter((summary) => summary.revokedAt === null).length;
    // This account already used part of its hourly creation allowance above; start that counter afresh.
    await svc().from("rate_limits").delete().eq("bucket", buckets.apiKeyCreate(owner.id));
    for (let i = live; i < MAX_LIVE_API_KEYS; i += 1) {
      const extra = await createApiKey(actor, { name: `Key ${i}`, scopes: ["read"] });
      expect(extra.ok).toBe(true);
      if (extra.ok) apiKeyIds.add(extra.apiKey.id);
    }
    expect(await createApiKey(actor, { name: "One too many", scopes: ["read"] })).toMatchObject({ ok: false, code: "limit_reached" });
    expect(await revokeApiKey(actor, keyId)).toEqual({ ok: true });
    expect((await apiFailure(() => actorFromApiKey(apiRequest({ authorization: `Bearer ${key}` }, testIp()), "read"))).status).toBe(401);
  });
});

describe("daily allowances and referrals", () => {
  it("count per customer per UTC day and stop at the limit", async () => {
    const user = await createUser("usage");
    const actor = sessionActor(user);
    const limit = (await getPolicy({ fresh: true })).usage.deepResearchPerDay;
    expect(limit).toBeGreaterThan(0);
    for (let i = 1; i <= limit; i += 1) expect(await consumeAllowance(actor, "deepResearch")).toMatchObject({ allowed: true, used: i });
    expect(await consumeAllowance(actor, "deepResearch")).toMatchObject({ allowed: false, used: limit, remaining: 0, message: allowanceMessage("deepResearch", limit) });
    expect(await checkAllowance(actor, "research")).toMatchObject({ allowed: true, used: 0 });
    await refundAllowance(actor, "deepResearch");
    expect(await consumeAllowance(actor, "deepResearch")).toMatchObject({ allowed: true, used: limit });
  });

  it("adds the referral bonus for each confirmed referral", async () => {
    const referrer = await createUser("bonus");
    const friend = await createUser("bonus-friend");
    const actor = sessionActor(referrer);
    const code = (await ensureProfile(actor)).referral_code;
    referralCodes.add(code);
    await ensureProfile(sessionActor(friend));
    const policy = await getPolicy({ fresh: true });
    expect(await attachReferral(referrer.id, code)).toBe(false);
    expect(await attachReferral(friend.id, code)).toBe(true);
    expect(await dailyLimit(actor, "research")).toBe(policy.usage.researchPerDay);
    await svc().from("referrals").update({ status: "verified", verified_at: new Date().toISOString() }).eq("referred_user_id", friend.id);
    expect(await dailyLimit(actor, "research")).toBe(policy.usage.researchPerDay + policy.usage.referralBonusResearch);
  });

  it("counts visits to a referral link, a few per visitor at most", async () => {
    const referrer = await createUser("visits");
    const code = (await ensureProfile(sessionActor(referrer))).referral_code;
    referralCodes.add(code);
    const visitor = testIp();
    expect(await recordReferralVisit(code, visitor)).toBe(true);
    expect(await recordReferralVisit(code.toLowerCase(), visitor)).toBe(true);
    expect(await recordReferralVisit("ZZZZ9999", visitor)).toBe(false);
    expect((await svc().from("referral_visits").select("code, visits").eq("code", code)).data).toEqual([{ code, visits: 2 }]);

    const eager = testIp();
    await takeLimit(buckets.referralVisitIp(eager), { ...AUTH_LIMITS.referralVisitPerIp, cost: AUTH_LIMITS.referralVisitPerIp.limit });
    expect(await recordReferralVisit(code, eager)).toBe(false);
    expect((await svc().from("referral_visits").select("visits").eq("code", code).single()).data?.visits).toBe(2);
  });
});

describe("email sending, unsubscribe and preferences (finding 9)", () => {
  it("sends optional email only while the customer wants it, with a working one-click unsubscribe", async () => {
    const user = await createUser("mail");
    await ensureProfile(sessionActor(user));
    const mail = researchComplete({ title: "Hooks that work <b>", headline: "Three patterns stood out", summaryLines: ["One", "Two"], url: `${SITE}/research/1` });
    const input = { to: user.email, subject: mail.subject, html: mail.html, text: mail.text, kind: "research_complete", userId: user.id, essential: false, unsubscribe: { userId: user.id, category: "research_complete" as const } };

    expect(await sendEmail({ ...input, dedupeKey: `run:${suffix}` })).toMatchObject({ status: "sent" });
    expect(await sendEmail({ ...input, dedupeKey: `run:${suffix}` })).toEqual({ status: "skipped", reason: "duplicate" });
    const delivered = await latestMail(user.email, "Your research is ready");
    const unsubscribe = (delivered.Text.match(/https?:\/\/\S+\/email\/unsubscribe\?token=\S+/) ?? [])[0] ?? "";
    const headers = await mailHeaders(delivered.ID);
    expect(headers["List-Unsubscribe"]).toEqual([`<${unsubscribe}>`]);
    expect(headers["List-Unsubscribe-Post"]).toEqual(["List-Unsubscribe=One-Click"]);
    const claim = verifyUnsubscribeToken(new URL(unsubscribe).searchParams.get("token"));
    expect(claim).toMatchObject({ userId: user.id, category: "research_complete" });
    if (!claim) return;
    expect(await applyUnsubscribe(claim)).toBe(true);
    expect(await sendEmail(input)).toEqual({ status: "skipped", reason: "preferences" });
    const alert = contentAlert({ title: "A new format", line: "Worth a look", url: `${SITE}/today` });
    expect(await sendEmail({ to: user.email, subject: alert.subject, html: alert.html, text: alert.text, kind: "content_alert", essential: false, unsubscribe: { userId: user.id, category: "content_alerts" } })).toEqual({ status: "skipped", reason: "preferences" });
    expect(await sendEmail({ to: user.email, subject: "x", html: "<p>x</p>", text: "x", kind: REFUSED_KIND, userId: user.id, essential: false })).toEqual({ status: "skipped", reason: "invalid" });
    await applyUnsubscribe({ userId: user.id, category: "all" });
    expect(await sendEmail({ to: user.email, subject: "About your account", html: "<p>Hello</p>", text: "Hello", kind: "account_notice", userId: user.id, essential: true })).toMatchObject({ status: "sent" });
    const log = await svc().from("email_log").select("kind, status").eq("user_id", user.id).order("created_at");
    expect(log.data?.map((row) => `${row.kind}:${row.status}`)).toEqual([
      "research_complete:sent",
      "research_complete:skipped",
      "content_alert:skipped",
      `${REFUSED_KIND}:skipped`,
      "account_notice:sent",
    ]);
  });

  it("changes nothing on GET, never limits a valid one-click POST, and limits only invalid tokens", async () => {
    const user = await createUser("unsub");
    await ensureProfile(sessionActor(user));
    const token = signUnsubscribeToken(user.id, "digest");
    await svc().from("email_preferences").update({ digest: "weekly" }).eq("user_id", user.id);
    const ip = testIp();
    const request = (method: "GET" | "POST", value: string) =>
      new NextRequest(`${SITE}/email/unsubscribe?token=${encodeURIComponent(value)}`, { method, headers: { "x-vercel-forwarded-for": ip } });

    expect(await redirectOf(() => unsubscribeGet(request("GET", token)))).toBe(`/email/preferences?token=${encodeURIComponent(token)}`);
    expect((await svc().from("email_preferences").select("digest").eq("user_id", user.id).single()).data?.digest).toBe("weekly");

    // The address is already over its limit for bad tokens; a valid one-click unsubscribe still works.
    await takeLimit(buckets.unsubscribeInvalidIp(ip), { ...AUTH_LIMITS.unsubscribeInvalidPerIp, cost: AUTH_LIMITS.unsubscribeInvalidPerIp.limit });
    expect((await unsubscribePost(request("POST", token))).status).toBe(200);
    expect((await unsubscribePost(request("POST", token))).status).toBe(200);
    expect((await svc().from("email_preferences").select("digest").eq("user_id", user.id).single()).data?.digest).toBe("off");
    expect((await unsubscribePost(request("POST", `${token}x`))).status).toBe(429);

    const bad = await unsubscribePost(new NextRequest(`${SITE}/email/unsubscribe?token=nonsense`, { method: "POST", headers: { "x-vercel-forwarded-for": testIp() } }));
    expect(bad.status).toBe(400);
  });

  it("saves preferences from an email link or for the signed-in customer, and for no one else", async () => {
    const user = await createUser("prefs");
    await ensureProfile(sessionActor(user));
    openBrowser(testIp());
    const fields = { researchComplete: "on", digest: "daily", productUpdates: "on" };
    expect(await saveEmailPreferencesAction(IDLE_FORM_STATE, formOf({ ...fields, token: signUnsubscribeToken(user.id, "all") }))).toMatchObject({ status: "success" });
    expect((await svc().from("email_preferences").select("research_complete, digest, content_alerts, product_updates, unsubscribed_all").eq("user_id", user.id).single()).data).toEqual({
      research_complete: true,
      digest: "daily",
      content_alerts: false,
      product_updates: true,
      unsubscribed_all: false,
    });
    expect(await saveEmailPreferencesAction(IDLE_FORM_STATE, formOf({ ...fields, token: "forged.token" }))).toMatchObject({ status: "error", code: "invalid_link" });
    expect(await saveEmailPreferencesAction(IDLE_FORM_STATE, formOf(fields))).toMatchObject({ status: "error", code: "not_signed_in" });
    expect(await saveEmailPreferencesAction(IDLE_FORM_STATE, formOf({ ...fields, digest: "hourly", token: signUnsubscribeToken(user.id, "all") }))).toMatchObject({ status: "error", code: "invalid" });
  });
});

describe("old rate-limit windows are removed (finding 8)", () => {
  it("deletes windows older than two days and keeps recent ones, for the server only", () => {
    const psql = (sql: string) =>
      execFileSync("psql", ["postgresql://postgres:postgres@127.0.0.1:54322/postgres", "-Atq", "-v", "ON_ERROR_STOP=1", "-c", sql], { encoding: "utf8" }).trim();
    const old = `it-purge-old-${suffix}`;
    const recent = `it-purge-recent-${suffix}`;
    // Inside a transaction that is rolled back: the function is proven without removing anyone else's rows.
    const out = psql(`begin;
      insert into intel.rate_limits (bucket, window_start, count) values ('${old}', now() - interval '3 days', 1), ('${recent}', now() - interval '1 day', 1);
      select intel.purge_rate_limits(1000000) >= 1;
      select bucket from intel.rate_limits where bucket in ('${old}', '${recent}');
      rollback;`);
    expect(out.split("\n")).toEqual(["t", recent]);
    expect(psql("select has_function_privilege('authenticated', 'intel.purge_rate_limits(integer)', 'execute')::text || ' ' || has_function_privilege('service_role', 'intel.purge_rate_limits(integer)', 'execute')::text")).toBe("false true");
  });
});

describe("account deletion (findings 6, 8 and 14)", () => {
  it("deletes an account created here and used nowhere else, with everything in it", async () => {
    const user = await createUser("delete", { createdHere: true });
    await ensureProfileForAccount(user.id);
    const jar = await signedInJar(user.email);
    browser.cookies = new Map(jar);
    const state = await getSessionState();
    expect(state.status).toBe("signed_in");
    if (state.status !== "signed_in") return;
    expect(await accountDeletionPlan(state.actor)).toMatchObject({ mode: "delete" });

    expect(await deleteAccount({ password: "not-the-password" }, { ip: testIp() }, deps(cookieClient(jar)))).toMatchObject({ ok: false, code: "wrong_password" });
    expect(await deleteAccount({ password: PASSWORD }, { ip: testIp() }, deps(cookieClient(jar)))).toEqual({ ok: true, redirectTo: "/login?notice=account_deleted" });
    expect(await accountOf(user.id)).toBeNull();
    expect(await count("profiles", "user_id", user.id)).toBe(0);
    expect((await latestMail(user.email, SUBJECT.deleted)).Subject).toContain("deleted");
    expect(await count("email_log", "to_email", user.email)).toBe(0);
  });

  it("closes an account the other Legiit service may use: removes the data here, keeps the sign-in, and can be reopened", async () => {
    const user = await createUser("close");
    const actor = sessionActor(user);
    await ensureProfile(actor);
    const db = svc();
    expect((await db.from("watchlists").insert({ user_id: user.id, name: `List ${suffix}` })).error).toBeNull();
    // A topic only this customer follows: its shown follower count must drop with the follow.
    const topic = await db.from("topics").insert({ slug: `it-acc-close-${suffix}`, name: `It acc close ${suffix}`, follower_count: 1 }).select("id").single();
    expect(topic.error).toBeNull();
    const topicId = topic.data?.id ?? "";
    topicIds.add(topicId);
    expect((await db.from("user_topics").insert({ user_id: user.id, topic_id: topicId, source: "manual" })).error).toBeNull();
    const created = await createApiKey(actor, { name: "Key", scopes: ["read"] });
    if (created.ok) apiKeyIds.add(created.apiKey.id);
    const call = await db.from("provider_calls").insert({ model: "test", operation: "test", origin: "user", status: "ok", user_id: user.id, tool_calls: { q: "private" } }).select("id").single();
    expect(call.error).toBeNull();
    if (call.data) providerCallIds.add(call.data.id);
    const event = await db.from("system_events").insert({ source: "test", message: `trace ${suffix}`, detail: { userId: user.id } }).select("id").single();
    expect(event.error).toBeNull();
    if (event.data) eventIds.add(event.data.id);
    await takeLimit(buckets.usage("research", user.id), { limit: 10, windowSeconds: 86_400 });
    // A counter that merely contains the account id is not the account's and must stay (exact names only).
    const decoy = `it-decoy:${user.id}:${suffix}`;
    extraBuckets.add(decoy);
    await takeLimit(decoy, { limit: 10, windowSeconds: 3600 });

    const jar = await signedInJar(user.email);
    browser.cookies = new Map(jar);
    const state = await getSessionState();
    if (state.status !== "signed_in") throw new Error("expected a session");
    const plan = await accountDeletionPlan(state.actor);
    expect(plan.mode).toBe("close");
    expect(plan.details.join(" ")).toMatch(/another Legiit service/);
    expect(await deleteAccount({ password: PASSWORD }, { ip: testIp() }, deps(cookieClient(jar)))).toEqual({ ok: true, redirectTo: "/login?notice=account_closed" });

    expect(await accountOf(user.id)).not.toBeNull();
    const profile = (await db.from("profiles").select("*").eq("user_id", user.id).single()).data as Record<string, unknown> | null;
    expect(profile?.closed_at).toBeTruthy();
    expect(profile?.display_name ?? null).toBeNull();
    expect(await count("watchlists", "user_id", user.id)).toBe(0);
    expect(await count("api_keys", "user_id", user.id)).toBe(0);
    expect((await db.from("topics").select("follower_count").eq("id", topicId).single()).data?.follower_count).toBe(0);
    expect((await db.from("provider_calls").select("user_id, tool_calls").eq("id", call.data?.id ?? "").single()).data).toEqual({ user_id: null, tool_calls: null });
    expect((await db.from("system_events").select("id").eq("id", event.data?.id ?? -1)).data).toEqual([]);
    expect((await peekLimit(buckets.usage("research", user.id), { limit: 10, windowSeconds: 86_400 })).used).toBe(0);
    expect((await peekLimit(decoy, { limit: 10, windowSeconds: 3600 })).used).toBe(1);
    expect((await latestMail(user.email, SUBJECT.closed)).Subject).toContain("closed");

    // The closed account cannot use the product, even with the right password.
    expect(await signIn({ email: user.email, password: PASSWORD }, { ip: testIp() }, deps(memoryClient()))).toMatchObject({ ok: false, code: "account_closed" });

    // Signing up again with the address sends a link that reopens it, fresh.
    expect(await signUp({ email: user.email }, { ip: testIp() }, deps())).toEqual({ ok: true, message: CHECK_EMAIL_MESSAGE });
    const reopen = linkParamsIn((await latestMail(user.email, SUBJECT.reopen)).Text);
    expect(reopen).toMatchObject({ type: "recovery", intent: "reopen" });
    const reopenJar = new Map<string, string>();
    expect(await confirmEmailLink(reopen, { ip: testIp() }, deps(cookieClient(reopenJar)))).toMatchObject({ ok: true, intent: "reopen", userId: user.id, redirectTo: "/welcome" });
    expect(((await db.from("profiles").select("*").eq("user_id", user.id).single()).data as Record<string, unknown> | null)?.closed_at ?? null).toBeNull();
  });
});

describe("two customers through the public API", () => {
  it("A reads only A's rows, writes nothing directly, and a visitor without an account reads nothing", async () => {
    const a = await createUser("iso-a");
    const b = await createUser("iso-b");
    const db = svc();
    for (const user of [a, b]) {
      const actor = sessionActor(user);
      await ensureProfile(actor);
      const created = await createApiKey(actor, { name: `Key of ${user.email}`, scopes: ["read"] });
      if (created.ok) apiKeyIds.add(created.apiKey.id);
      expect((await db.from("watchlists").insert({ user_id: user.id, name: `List ${suffix}` })).error).toBeNull();
    }
    await db.from("profiles").update({ display_name: "Customer B", business_context: "B's private notes" }).eq("user_id", b.id);

    const client = memoryClient();
    expect((await client.auth.verifyOtp({ token_hash: await magicToken(a.email), type: "magiclink" })).error).toBeNull();
    const token = (await client.auth.getSession()).data.session?.access_token ?? "";

    expect(rowsOf(await rest("profiles?select=*", token)).map((row) => row.user_id)).toEqual([a.id]);
    expect(rowsOf(await rest(`profiles?select=*&user_id=eq.${b.id}`, token))).toEqual([]);
    expect(rowsOf(await rest("email_preferences?select=user_id", token))).toEqual([{ user_id: a.id }]);
    expect(rowsOf(await rest("api_keys?select=id,user_id,prefix", token)).map((row) => row.user_id)).toEqual([a.id]);
    expect((await rest("api_keys?select=key_hash", token)).status).toBeGreaterThanOrEqual(400);
    expect(rowsOf(await rest("watchlists?select=user_id", token)).map((row) => row.user_id)).toEqual([a.id]);

    // The application's own reads for a browser session run under row-level security too (finding
    // 19): the customer's own rows come back, and another customer's rows behave like missing rows.
    const viaSession = actorFromUser(client, a.user, false);
    expect((await getProfile(viaSession))?.user_id).toBe(a.id);
    expect((await listApiKeys(viaSession)).map((summary) => summary.name)).toEqual([`Key of ${a.email}`]);
    expect(await getProfile({ ...viaSession, userId: b.id })).toBeNull();
    expect(await listApiKeys({ ...viaSession, userId: b.id })).toEqual([]);

    // No direct writes at all: everything goes through the application.
    const writes: [string, string, unknown][] = [
      [`profiles?user_id=eq.${a.id}`, "PATCH", { display_name: "Mine" }],
      [`profiles?user_id=eq.${b.id}`, "PATCH", { display_name: "Hacked" }],
      [`email_preferences?user_id=eq.${b.id}`, "PATCH", { unsubscribed_all: true }],
      ["api_keys", "POST", { user_id: a.id, name: "x", prefix: "li_AAAAAAAA", key_hash: "0".repeat(64), scopes: ["read"] }],
      [`api_keys?user_id=eq.${b.id}`, "DELETE", undefined],
      ["user_roles", "POST", { user_id: a.id, role: "admin" }],
      [`watchlists?user_id=eq.${b.id}`, "DELETE", undefined],
      ["watchlists", "POST", { user_id: a.id, name: "Planted" }],
    ];
    for (const [path, method, body] of writes) {
      expect((await rest(path, token, { method, body, prefer: "return=representation" })).status, `${method} ${path}`).toBeGreaterThanOrEqual(400);
    }
    expect((await db.from("profiles").select("display_name").eq("user_id", a.id).single()).data?.display_name ?? null).toBeNull();
    expect((await db.from("profiles").select("display_name, business_context").eq("user_id", b.id).single()).data).toEqual({ display_name: "Customer B", business_context: "B's private notes" });
    expect(await count("watchlists", "user_id", b.id)).toBe(1);
    expect(await count("user_roles", "user_id", a.id)).toBe(0);

    for (const table of ["provider_calls", "jobs", "settings", "user_roles", "rate_limits", "email_log", "audit_log", "system_events", "referral_visits"]) {
      expect((await rest(`${table}?select=*&limit=5`, token)).status, table).toBeGreaterThanOrEqual(400);
    }
    expect((await rest("rpc/take_rate_limit", token, { method: "POST", body: { p_bucket: buckets.signInEmail(b.email), p_window_seconds: 900, p_limit: 1, p_cost: -5 } })).status).toBeGreaterThanOrEqual(400);

    const anon = env.supabaseAnonKey();
    for (const table of ["profiles", "email_preferences", "api_keys", "watchlists", "referrals", "provider_calls", "user_roles"]) {
      expect(readNothing(await rest(`${table}?select=*&limit=5`, anon)), table).toBe(true);
    }
  });
});

describe("the forms, end to end, as a browser uses them", () => {
  it("signs up without a password, confirms on a button, chooses a password, signs out and in, and deletes the account", async () => {
    const email = testEmail("e2e");
    openBrowser(testIp());

    expect(await signUpAction(IDLE_FORM_STATE, formOf({ email: "nope", firstName: "" }))).toMatchObject({ status: "error", code: "invalid", values: { email: "nope" } });
    expect(await redirectOf(() => signUpAction(IDLE_FORM_STATE, formOf({ email, firstName: "Grace", password: "ignored-password-1" })))).toBe("/check-email?for=signup");
    expect(browser.cookies.get("li_pending_email")).toBe(email);
    expect(await resendEmailAction(IDLE_FORM_STATE, formOf({ email, for: "signup" }))).toMatchObject({ status: "success" });

    // Only the newest link works.
    const link = linkParamsIn((await latestMail(email, SUBJECT.confirm)).Text);
    expect(await redirectOf(() => confirmEmailLinkAction(IDLE_FORM_STATE, formOf({ ...link, extra: "ignored" })))).toBe("/reset-password");
    expect(await passwordFormMode(new Date())).toEqual({ mode: "choose", email });

    expect(await resetPasswordAction(IDLE_FORM_STATE, formOf({ password: NEW_PASSWORD, confirmPassword: `${NEW_PASSWORD}x` }))).toMatchObject({ status: "error", fieldErrors: { confirmPassword: "The two passwords do not match." } });
    expect(await redirectOf(() => resetPasswordAction(IDLE_FORM_STATE, formOf({ password: NEW_PASSWORD, confirmPassword: NEW_PASSWORD })))).toBe("/welcome");
    expect((await getSessionState()).status).toBe("signed_in");
    expect((await latestMail(email, SUBJECT.welcome)).Text).toContain("Grace");

    expect(await redirectOf(() => signOutAction())).toBe("/login?notice=signed_out");
    expect([...browser.cookies.keys()].filter(isSessionCookieName)).toEqual([]);
    expect(await signInAction(IDLE_FORM_STATE, formOf({ email, password: "" }))).toMatchObject({ status: "error", code: "invalid" });
    expect(await redirectOf(() => signInAction(IDLE_FORM_STATE, formOf({ email, password: NEW_PASSWORD, next: "/research/42?tab=posts" })))).toBe("/research/42?tab=posts");
    expect(await passwordFormMode(new Date())).toEqual({ mode: "change", email });

    expect(await redirectOf(() => forgotPasswordAction(IDLE_FORM_STATE, formOf({ email })))).toBe("/check-email?for=reset");
    expect(await deleteAccountAction(IDLE_FORM_STATE, formOf({ password: "" }))).toMatchObject({ status: "error", code: "invalid" });
    expect(await redirectOf(() => deleteAccountAction(IDLE_FORM_STATE, formOf({ password: NEW_PASSWORD })))).toBe("/login?notice=account_deleted");
    expect(await findAccountByEmail(email)).toBeNull();
    expect([...browser.cookies.keys()].filter(isSessionCookieName)).toEqual([]);
  });
});

describe("the proxy (findings 4 and 12)", () => {
  const origin = "http://127.0.0.1:3000";
  const waiting: Promise<unknown>[] = [];
  const event = { waitUntil: (work: Promise<unknown>) => void waiting.push(work) } as unknown as NextFetchEvent;
  const forwardedPath = (response: Response) => response.headers.get("x-middleware-request-x-li-path");

  it("passes the requested path on, ignores a forged one, and leaves machine endpoints and files alone", async () => {
    const page = await proxy(new NextRequest(`${origin}/creators/abc?tab=sources&_rsc=1x2y3`, { headers: { "x-li-path": "https://evil.example/" } }), event);
    expect(page.status).toBe(200);
    expect(forwardedPath(page)).toBe("/creators/abc?tab=sources");
    // A signed-in page asked for without a session goes straight to sign-in, remembering the page.
    const signedOut = await proxy(new NextRequest(`${origin}/research/abc?tab=sources`), event);
    expect(signedOut.status).toBe(307);
    const location = new URL(signedOut.headers.get("location") ?? "", origin);
    expect(location.pathname + location.search).toBe("/login?next=%2Fresearch%2Fabc%3Ftab%3Dsources");
    for (const path of ["/api/v1/library", "/api/cron/tick", "/api/worker/run", "/api/mcp", "/_next/static/chunks/main.js", "/logo.png", "/robots.txt"]) {
      const skipped = await proxy(new NextRequest(`${origin}${path}`, { headers: { cookie: `${SESSION_COOKIE_NAME}=base64-bm90LWEtc2Vzc2lvbg` } }), event);
      expect(forwardedPath(skipped), path).toBeNull();
      expect(skipped.cookies.getAll(), path).toEqual([]);
    }
    expect(forwardedPath(await proxy(new NextRequest(`${origin}/api/app/runs/1`), event))).toBe("/api/app/runs/1");
  });

  it("remembers a referral code for 30 days and counts the visit in the background", async () => {
    const referrer = await createUser("proxy-ref");
    const code = (await ensureProfile(sessionActor(referrer))).referral_code;
    referralCodes.add(code);
    const visitor = testIp();
    waiting.length = 0;
    const response = await proxy(new NextRequest(`${origin}/?ref=${code.toLowerCase()}`, { headers: { accept: "text/html", "sec-fetch-dest": "document", "x-vercel-forwarded-for": visitor } }), event);
    expect(response.cookies.get("li_ref")).toMatchObject({ name: "li_ref", value: code, httpOnly: true, sameSite: "lax", path: "/", maxAge: 60 * 60 * 24 * 30 });
    expect(waiting).toHaveLength(1);
    await Promise.all(waiting);
    expect((await svc().from("referral_visits").select("visits").eq("code", code).single()).data?.visits).toBe(1);
    expect((await peekLimit(buckets.referralVisitIp(visitor), AUTH_LIMITS.referralVisitPerIp)).used).toBe(1);
  });

  it("renews an expired session, and keeps it when the auth server answers 429", async () => {
    const user = await createUser("proxy-session");
    const jar = await signedInJar(user.email);
    const cookieHeader = (source: Map<string, string>) => [...source].map(([name, value]) => `${name}=${value}`).join("; ");

    const fresh = await proxy(new NextRequest(`${origin}/today`, { headers: { cookie: cookieHeader(jar) } }), event);
    expect(fresh.cookies.getAll()).toEqual([]);

    // Make the stored session look expired, exactly as it would an hour later.
    const stored = await combineChunks(SESSION_COOKIE_NAME, async (name) => jar.get(name));
    const session = JSON.parse(stringFromBase64URL((stored ?? "").slice("base64-".length))) as { expires_at: number; refresh_token: string };
    const oldRefreshToken = session.refresh_token;
    session.expires_at = Math.floor(Date.now() / 1000) - 60;
    const expired = new Map<string, string>();
    for (const chunk of createChunks(SESSION_COOKIE_NAME, `base64-${stringToBase64URL(JSON.stringify(session))}`)) expired.set(chunk.name, chunk.value);

    // The auth server is over its limit: the browser keeps its cookies (no removals are sent).
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/auth/v1/")) return new Response(JSON.stringify({ code: "over_request_rate_limit" }), { status: 429, headers: { "Content-Type": "application/json" } });
      return realFetch(input, init);
    });
    try {
      const throttled = await proxy(new NextRequest(`${origin}/today`, { headers: { cookie: cookieHeader(expired) } }), event);
      expect(throttled.status).toBe(200);
      expect(throttled.cookies.getAll().filter((cookie) => isSessionCookieName(cookie.name))).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }

    const renewed = await proxy(new NextRequest(`${origin}/today?from=test`, { headers: { cookie: cookieHeader(expired) } }), event);
    expect(renewed.status).toBe(200);
    const written = renewed.cookies.getAll().filter((cookie) => isSessionCookieName(cookie.name) && cookie.value !== "");
    expect(written.length).toBeGreaterThan(0);
    for (const cookie of written) expect(cookie).toMatchObject({ httpOnly: true, sameSite: "lax", path: "/" });
    const next = new Map(written.map((cookie) => [cookie.name, cookie.value]));
    const renewedRaw = await combineChunks(SESSION_COOKIE_NAME, async (name) => next.get(name));
    const renewedSession = JSON.parse(stringFromBase64URL((renewedRaw ?? "").slice("base64-".length))) as { refresh_token: string; user: { id: string } };
    expect(renewedSession.user.id).toBe(user.id);
    expect(renewedSession.refresh_token).not.toBe(oldRefreshToken);
    expect(renewed.headers.get("cache-control") ?? "").toMatch(/no-store|private/);

    expect(await signOut(deps(cookieClient(next)))).toEqual({ ok: true });
    expect([...next.keys()].filter(isSessionCookieName)).toEqual([]);
  });
});
