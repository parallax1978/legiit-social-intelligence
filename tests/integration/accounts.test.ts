import { createHash } from "node:crypto";
import { combineChunks, createChunks, createServerClient, stringFromBase64URL, stringToBase64URL } from "@supabase/ssr";
import { createClient, type User } from "@supabase/supabase-js";
import { NextRequest, type NextFetchEvent } from "next/server";
import { afterAll, describe, expect, it, vi } from "vitest";
import { deleteAccountAction, forgotPasswordAction, resetPasswordAction, signInAction, signOutAction, signUpAction } from "@/app/(auth)/actions";
import { GET as confirmGet, HEAD as confirmHead } from "@/app/auth/confirm/route";
import { GET as unsubscribeGet, POST as unsubscribePost } from "@/app/email/unsubscribe/route";
import { actorFromUser, type Actor } from "@/lib/auth/actor";
import { grantAdminIfListed, isAdmin } from "@/lib/auth/admin";
import { actorFromApiKey, apiRateLimit, createApiKey, generateApiKey, listApiKeys, MAX_LIVE_API_KEYS, revokeApiKey } from "@/lib/auth/api-keys";
import { isApiError, type ApiError } from "@/lib/auth/errors";
import {
  confirmLink,
  deleteAccount,
  requestPasswordReset,
  resendConfirmation,
  signIn,
  signOut,
  signUp,
  updatePassword,
  type FlowDeps,
  type MessageResult,
} from "@/lib/auth/flows";
import { IDLE_FORM_STATE } from "@/lib/auth/form-state";
import { ensureProfile, getProfile, updateProfile } from "@/lib/auth/profile";
import { sendEmail } from "@/lib/email/send";
import { contentAlert, researchComplete } from "@/lib/email/templates";
import { applyUnsubscribe, signUnsubscribeToken, verifyUnsubscribeToken } from "@/lib/email/unsubscribe";
import { env } from "@/lib/env";
import { AUTH_LIMITS, buckets, peekLimit, takeLimit } from "@/lib/limits/rate";
import { allowanceMessage, checkAllowance, consumeAllowance, dailyLimit, refundAllowance } from "@/lib/limits/usage";
import { attachReferral, recordReferralVisit } from "@/lib/referrals/record";
import { getPolicy } from "@/lib/settings/store";
import type { Database } from "@/lib/supabase/database.types";
import { SESSION_COOKIE_NAME, isSessionCookieName, sessionCookieOptions, userClient } from "@/lib/supabase/server";
import { svc, type Db } from "@/lib/supabase/service";
import { proxy } from "@/proxy";

/**
 * A stand-in for the one thing these tests cannot have: a request running inside Next. Server
 * actions and route handlers read the request's headers and cookies through `next/headers` and
 * postpone work with `after()`; here those are a plain cookie jar, a Headers object and a list.
 * Everything else (the auth server, the database, the mail server) is real.
 */
const browser = vi.hoisted(() => ({
  cookies: new Map<string, string>(),
  headers: new Headers(),
  afterResponse: [] as Promise<unknown>[],
}));

vi.mock("next/headers", () => ({
  headers: async () => browser.headers,
  cookies: async () => ({
    get: (name: string) => (browser.cookies.has(name) ? { name, value: browser.cookies.get(name) ?? "" } : undefined),
    getAll: () => [...browser.cookies].map(([name, value]) => ({ name, value })),
    set: (name: string, value: string, options?: { maxAge?: number }) => {
      if (value === "" || options?.maxAge === 0) browser.cookies.delete(name);
      else browser.cookies.set(name, value);
    },
  }),
}));

vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (task: unknown) => {
    browser.afterResponse.push(Promise.resolve(typeof task === "function" ? (task as () => unknown)() : task));
  },
}));

/**
 * Accounts and email against the local stack: real Supabase Auth (GoTrue), real Postgres with
 * row-level security, real Mailpit. Every account, address and counter created here carries a
 * random suffix and is removed afterwards; nothing else in the shared database is touched.
 *
 * The auth server limits sign-ins and link checks per 5 minutes for the whole machine, so this file
 * keeps both low (about a dozen each).
 */

const suffix = Math.random().toString(36).slice(2, 10);
const SITE = env.siteUrl();
const MAILPIT = env.mailpitUrl();
const PASSWORD = `Kq7!vTz9-${suffix}`;
const startedAt = new Date().toISOString();

const emails = new Set<string>();
const userIds = new Set<string>();
const ips = new Set<string>();
const apiKeyIds = new Set<string>();
const referralCodes = new Set<string>();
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

/** A plain supabase-js client that keeps its session in memory: stands in for the cookie-bound client. */
function memoryClient(): Db {
  return createClient<Database, "intel">(env.supabaseUrl(), env.supabaseAnonKey(), {
    db: { schema: "intel" },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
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

const FAST: Pick<FlowDeps, "minDurationMs"> = { minDurationMs: { signUp: 0, other: 0 } };

function deps(client?: Db, extra: Partial<FlowDeps> = {}): Partial<FlowDeps> {
  return { ...FAST, ...(client ? { sessionClient: async () => client } : {}), ...extra };
}

type TestUser = { id: string; email: string; user: User };

async function createUser(label: string, opts: { confirmed?: boolean; password?: string } = {}): Promise<TestUser> {
  const email = testEmail(label);
  const { data, error } = await svc().auth.admin.createUser({ email, password: opts.password ?? PASSWORD, email_confirm: opts.confirmed ?? true });
  if (error || !data.user) throw new Error(`could not create test user ${label}: ${error?.message ?? "no user"}`);
  userIds.add(data.user.id);
  return { id: data.user.id, email, user: data.user };
}

function sessionActor(user: TestUser, overrides: Partial<Actor> = {}): Actor {
  return { userId: user.id, email: user.email, emailVerified: true, isAdmin: false, via: "session", scopes: ["*"], db: svc(), ...overrides };
}

/** A one-time sign-in link for an existing account (does not count as a password sign-in). */
async function magicToken(email: string): Promise<string> {
  const { data, error } = await svc().auth.admin.generateLink({ type: "magiclink", email });
  if (error || !data.properties) throw new Error(`could not create a sign-in link: ${error?.message ?? "no link"}`);
  return data.properties.hashed_token;
}

async function accountOf(userId: string): Promise<User | null> {
  const { data } = await svc().auth.admin.getUserById(userId);
  return data.user ?? null;
}

async function count(table: "profiles" | "email_preferences" | "api_keys" | "research_sessions" | "research_runs" | "run_searches" | "watchlists" | "saved_items" | "user_roles", column: string, value: string): Promise<number> {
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

/** Our own /auth/confirm link inside an email's text version. */
function confirmLinkIn(text: string, type?: string): URL {
  const links = (text.match(/https?:\/\/\S+/g) ?? []).map((raw) => new URL(raw)).filter((url) => url.pathname === "/auth/confirm");
  const link = type ? links.find((url) => url.searchParams.get("type") === type) : links[0];
  if (!link) throw new Error("the email has no confirmation link");
  return link;
}

function tokenOf(link: URL): string {
  const token = link.searchParams.get("token_hash");
  if (!token) throw new Error("the link has no token");
  return token;
}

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

function apiRequest(headers: Record<string, string>): Request {
  return new Request("https://intel.example.test/api/v1/library", { headers });
}

// --- A stand-in browser for server actions and route handlers ---------------------------------

/** A new browser (no cookies) at a visitor address. */
function openBrowser(ip: string): void {
  browser.cookies.clear();
  browser.headers = new Headers({ "x-forwarded-for": ip, "user-agent": "accounts-test" });
}

/** Run what the server postponed until after the response (sending email). */
async function afterResponse(): Promise<void> {
  await Promise.all(browser.afterResponse.splice(0));
}

function formOf(fields: Record<string, string>): FormData {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.set(name, value);
  return form;
}

/** Where a server action or route handler redirected to (`redirect()` throws to leave the function). */
async function redirectOf(run: () => unknown): Promise<string> {
  try {
    await run();
  } catch (err) {
    const digest = typeof err === "object" && err !== null && "digest" in err ? String(err.digest) : "";
    const parts = digest.split(";");
    if (parts[0] === "NEXT_REDIRECT" && parts.length >= 5) return parts.slice(2, -2).join(";");
    throw err;
  }
  throw new Error("expected a redirect");
}

// --- Cleanup -------------------------------------------------------------------------------

afterAll(async () => {
  if (adminEmailsBefore === undefined) delete process.env.ADMIN_EMAILS;
  else process.env.ADMIN_EMAILS = adminEmailsBefore;

  const db = svc();
  const admin = db.auth.admin;

  // Accounts created through the flows are found by their address (a recovery link returns the account).
  for (const email of emails) {
    const { data } = await admin.generateLink({ type: "recovery", email });
    if (data.user) userIds.add(data.user.id);
  }

  const ids = [...userIds];
  const mine = [...emails];
  if (ids.length > 0) {
    await db.from("audit_log").delete().in("actor_user_id", ids);
    await db.from("audit_log").delete().in("target", ids);
    await db.from("email_log").delete().in("user_id", ids);
    for (const id of ids) await db.from("rate_limits").delete().like("bucket", `%${id}%`);
  }
  if (mine.length > 0) await db.from("email_log").delete().in("to_email", mine);
  // The two rows that carry no name: written by this file's account deletion, which is the only one in this window.
  await db.from("email_log").delete().eq("kind", "account_deleted").eq("to_email", "(removed)").gte("created_at", startedAt);
  await db.from("audit_log").delete().eq("action", "account.delete").is("actor_user_id", null).gte("created_at", startedAt);

  const counters: string[] = [];
  for (const ip of ips) {
    counters.push(buckets.signUpIp(ip), buckets.signInIp(ip), buckets.forgotIp(ip), buckets.resendIp(ip), buckets.confirmIp(ip), buckets.unsubscribeIp(ip), buckets.referralVisitIp(ip));
  }
  for (const email of mine) {
    counters.push(buckets.signUpEmail(email), buckets.signInEmail(email), buckets.forgotEmail(email), buckets.resendEmail(email));
  }
  for (const id of apiKeyIds) counters.push(buckets.apiKey(id));
  for (let i = 0; i < counters.length; i += 50) await db.from("rate_limits").delete().in("bucket", counters.slice(i, i + 50));
  for (const code of referralCodes) await db.from("referral_visits").delete().eq("code", code);
  await db.from("system_events").delete().eq("code", "email_invalid").eq("message", `Refused to send an email of kind ${REFUSED_KIND}`);

  // Deleting the account removes its profile, preferences, keys, roles, referrals and research (foreign keys).
  for (const id of ids) await admin.deleteUser(id);

  const messageIds: string[] = [];
  for (const email of mine) messageIds.push(...(await mailsTo(email)).map((mail) => mail.ID));
  if (messageIds.length > 0) {
    await fetch(`${MAILPIT}/api/v1/messages`, { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ IDs: messageIds }) });
  }
});

// -------------------------------------------------------------------------------------------

describe("sign-up, confirmation and sign-in", () => {
  const email = testEmail("signup");
  const ip = testIp();
  let first: MessageResult;
  let userId = "";
  let signupToken = "";
  let referrer: TestUser;
  let referrerCode = "";

  it("answers a new sign-up with 'check your email' and sends our own confirmation link", async () => {
    referrer = await createUser("referrer");
    referrerCode = (await ensureProfile(sessionActor(referrer))).referral_code;
    referralCodes.add(referrerCode);

    first = await signUp({ email: ` ${email.toUpperCase()} `, password: PASSWORD }, { ip, referralCode: referrerCode.toLowerCase() }, deps());
    expect(first).toEqual({ ok: true, message: "Check your email. We have sent a link to finish setting up your account." });

    const mail = await latestMail(email, "Confirm your email");
    const link = confirmLinkIn(mail.Text);
    expect(`${link.origin}${link.pathname}`).toBe(`${SITE}/auth/confirm`);
    expect(link.searchParams.get("type")).toBe("signup");
    expect(link.searchParams.get("next")).toBe("/welcome");
    expect([...link.searchParams.keys()].sort()).toEqual(["next", "token_hash", "type"]);
    signupToken = tokenOf(link);
    expect(mail.HTML).toContain(signupToken);
    // The link is ours, not Supabase's, and the email carries no password.
    expect(mail.Text).not.toContain("/auth/v1/verify");
    expect(`${mail.Text}${mail.HTML}`).not.toContain(PASSWORD);

    const log = await svc().from("email_log").select("user_id, kind, status, subject, meta").eq("to_email", email);
    expect(log.error).toBeNull();
    expect(log.data).toHaveLength(1);
    expect(log.data?.[0]).toMatchObject({ kind: "confirm_email", status: "sent" });
    userId = log.data?.[0]?.user_id ?? "";
    expect(userId).toMatch(/^[0-9a-f-]{36}$/);
    userIds.add(userId);

    const account = await accountOf(userId);
    expect(account?.email).toBe(email);
    expect(account?.email_confirmed_at ?? null).toBeNull();
    // The profile exists from the start, with the referral recorded but not yet counted.
    expect(await count("profiles", "user_id", userId)).toBe(1);
    expect(await count("email_preferences", "user_id", userId)).toBe(1);
    const referral = await svc().from("referrals").select("referrer_user_id, status, code").eq("referred_user_id", userId).single();
    expect(referral.data).toEqual({ referrer_user_id: referrer.id, status: "signed_up", code: referrerCode });
    const profile = await svc().from("profiles").select("referred_by, welcome_email_sent_at, onboarding_status").eq("user_id", userId).single();
    expect(profile.data).toEqual({ referred_by: referrer.id, welcome_email_sent_at: null, onboarding_status: "pending" });
  });

  it("does not sign in before the address is confirmed, and says how to fix it", async () => {
    const result = await signIn({ email, password: PASSWORD }, { ip }, deps(memoryClient()));
    expect(result).toMatchObject({ ok: false, code: "email_not_confirmed" });
    if (!result.ok) expect(result.message).toMatch(/confirm your email/i);
    // The password was right, so this does not count as a wrong guess against the address.
    expect((await peekLimit(buckets.signInEmail(email), AUTH_LIMITS.signInPerEmail)).used).toBe(0);
    expect((await peekLimit(buckets.signInIp(ip), AUTH_LIMITS.signInPerIp)).used).toBe(1);
  });

  it("confirms the account when the emailed token is checked through a plain supabase-js client, once", async () => {
    const plain = memoryClient();
    const verified = await plain.auth.verifyOtp({ token_hash: signupToken, type: "signup" });
    expect(verified.error).toBeNull();
    expect(verified.data.user?.id).toBe(userId);
    expect(verified.data.session?.access_token).toBeTruthy();
    expect((await accountOf(userId))?.email_confirmed_at).toBeTruthy();

    const again = await memoryClient().auth.verifyOtp({ token_hash: signupToken, type: "signup" });
    expect(again.error).not.toBeNull();
    expect(again.data.session).toBeNull();
  });

  it("signs in with the password, lands a new account on /welcome and sends the welcome email once", async () => {
    const failedBefore = (await peekLimit(buckets.signInEmail(email), AUTH_LIMITS.signInPerEmail)).used;
    const client = memoryClient();
    const result = await signIn({ email, password: PASSWORD }, { ip }, deps(client));
    expect(result).toEqual({ ok: true, userId, isNewAccount: true, redirectTo: "/welcome" });
    expect((await client.auth.getUser()).data.user?.id).toBe(userId);

    const welcome = await latestMail(email, "Welcome to Legiit Intelligence");
    expect(welcome.Text).toContain(`${SITE}/today`);
    expect(welcome.Text).toContain(`${SITE}/research`);

    // A second sign-in goes where the visitor was heading, and sends nothing.
    const second = await signIn({ email, password: PASSWORD, next: "/research?x=1" }, { ip }, deps(memoryClient()));
    expect(second).toMatchObject({ ok: true, redirectTo: "/research?x=1" });
    expect(await mailsWith(email, "Welcome to Legiit Intelligence")).toHaveLength(1);

    expect(await count("profiles", "user_id", userId)).toBe(1);
    expect(await count("email_preferences", "user_id", userId)).toBe(1);
    const profile = await svc().from("profiles").select("welcome_email_sent_at").eq("user_id", userId).single();
    expect(profile.data?.welcome_email_sent_at).toBeTruthy();
    // The referral counts now that the referred address is confirmed.
    const referral = await svc().from("referrals").select("status, verified_at").eq("referred_user_id", userId).single();
    expect(referral.data?.status).toBe("verified");
    expect(referral.data?.verified_at).toBeTruthy();
    // Successful sign-ins add nothing to the address's failed-attempt counter.
    expect((await peekLimit(buckets.signInEmail(email), AUTH_LIMITS.signInPerEmail)).used).toBeLessThanOrEqual(failedBefore);
  });

  it("answers a second sign-up for a registered address identically and tells only the mailbox", async () => {
    const again = await signUp({ email, password: `Other-${PASSWORD}` }, { ip: testIp() }, deps());
    expect(again).toEqual(first);

    const mail = await latestMail(email, "You already have a Legiit Intelligence account");
    expect(mail.Text).toContain(`${SITE}/login`);
    const reset = confirmLinkIn(mail.Text, "recovery");
    expect(reset.searchParams.get("next")).toBe("/reset-password");
    expect(await mailsWith(email, "Confirm your email")).toHaveLength(1);

    // The password typed by the second person did not become the account's password.
    const intruder = await signIn({ email, password: `Other-${PASSWORD}` }, { ip: testIp() }, deps(memoryClient()));
    expect(intruder).toEqual({ ok: false, code: "invalid_credentials", message: "Email or password is incorrect." });
  });

  it("gives an address that never confirmed a fresh link and makes its owner choose the password", async () => {
    const pending = testEmail("pending");
    const one = await signUp({ email: pending, password: `First-${PASSWORD}` }, { ip: testIp(), referralCode: referrerCode }, deps());
    const pendingId = (await svc().from("email_log").select("user_id").eq("to_email", pending).single()).data?.user_id ?? "";
    userIds.add(pendingId);
    expect((await svc().from("referrals").select("referrer_user_id, status").eq("referred_user_id", pendingId)).data).toEqual([{ referrer_user_id: referrer.id, status: "signed_up" }]);

    const two = await signUp({ email: pending, password: `Second-${PASSWORD}` }, { ip: testIp() }, deps());
    expect(one).toEqual(first);
    expect(two).toEqual(first);
    // Whoever signed up the second time did not come through that referral link: it no longer counts.
    expect((await svc().from("referrals").select("id").eq("referred_user_id", pendingId)).data).toEqual([]);
    expect((await svc().from("profiles").select("referred_by").eq("user_id", pendingId).single()).data?.referred_by).toBeNull();

    const mails = await mailsWith(pending, "Confirm your email");
    expect(mails).toHaveLength(2);
    const newest = await latestMail(pending, "Confirm your email");
    const link = confirmLinkIn(newest.Text, "signup");
    expect(link.searchParams.get("next")).toBe("/reset-password");
    expect(newest.Text).toMatch(/choose your password/i);

    // Neither typed password is the account's password any more.
    const stale = await signIn({ email: pending, password: `First-${PASSWORD}` }, { ip: testIp() }, deps(memoryClient()));
    expect(stale).toMatchObject({ ok: false, code: "invalid_credentials" });

    const client = memoryClient();
    const confirmed = await confirmLink({ tokenHash: tokenOf(link), type: "signup", next: "/today" }, { ip: testIp() }, deps(client));
    expect(confirmed).toMatchObject({ ok: true, type: "signup", userId: pendingId, redirectTo: "/reset-password" });
    if (!confirmed.ok) return;
    expect((await accountOf(confirmed.userId))?.app_metadata?.li_choose_password).toBe(true);

    const chosen = await updatePassword({ password: `Chosen-${PASSWORD}` }, { ip: testIp() }, deps(client));
    expect(chosen).toEqual({ ok: true, redirectTo: "/welcome" });
    const account = await accountOf(confirmed.userId);
    expect(account?.email_confirmed_at).toBeTruthy();
    expect(account?.app_metadata?.li_choose_password ?? null).toBeNull();
  });

  it("sends the confirmation again on request, and answers the same for an address without an account", async () => {
    const waiting = testEmail("waiting");
    await signUp({ email: waiting, password: PASSWORD }, { ip: testIp() }, deps());
    const ghost = testEmail("ghost-resend");
    const known = await resendConfirmation({ email: waiting }, { ip: testIp() }, deps());
    const unknown = await resendConfirmation({ email: ghost }, { ip: testIp() }, deps());
    const confirmed = await resendConfirmation({ email }, { ip: testIp() }, deps());
    expect(known).toEqual({ ok: true, message: "If that address is waiting to be confirmed, we have sent the email again." });
    expect(unknown).toEqual(known);
    expect(confirmed).toEqual(known);

    expect(await mailsWith(waiting, "Confirm your email")).toHaveLength(2);
    const link = confirmLinkIn((await latestMail(waiting, "Confirm your email")).Text, "signup");
    expect(link.searchParams.get("next")).toBe("/welcome");
    expect(await mailsTo(ghost)).toHaveLength(0);
    // Asking again for an address that is already confirmed creates no account and no second confirmation.
    expect(await mailsWith(email, "Confirm your email")).toHaveLength(1);
    expect(await mailsWith(email, "You already have a Legiit Intelligence account")).toHaveLength(2);
  });

  it("limits sign-ups per visitor address and resends per address", async () => {
    const policy = await getPolicy({ fresh: true });
    const busyIp = testIp();
    await takeLimit(buckets.signUpIp(busyIp), { limit: policy.usage.signupsPerIpPerHour, windowSeconds: 3600, cost: policy.usage.signupsPerIpPerHour });
    const blocked = await signUp({ email: testEmail("blocked"), password: PASSWORD }, { ip: busyIp }, deps());
    expect(blocked).toMatchObject({ ok: false, code: "rate_limited" });
    if (!blocked.ok) expect(blocked.retryAfterSeconds).toBeGreaterThan(0);
    expect(await mailsTo(testEmail("blocked"))).toHaveLength(0);

    const limits = { ...AUTH_LIMITS, resendPerEmail: { limit: 1, windowSeconds: 3600 } };
    const target = testEmail("resend-limit");
    expect((await resendConfirmation({ email: target }, { ip: testIp() }, deps(undefined, { limits }))).ok).toBe(true);
    expect(await resendConfirmation({ email: target }, { ip: testIp() }, deps(undefined, { limits }))).toMatchObject({ ok: false, code: "rate_limited" });
  });

  it("refuses invalid input before anything is sent or counted", async () => {
    const badIp = testIp();
    const weak = await signUp({ email: testEmail("weak"), password: "short" }, { ip: badIp }, deps());
    expect(weak).toMatchObject({ ok: false, code: "invalid" });
    if (!weak.ok) expect(weak.fieldErrors?.password).toMatch(/at least 10/);
    const badEmail = await signUp({ email: "not-an-email", password: PASSWORD }, { ip: badIp }, deps());
    expect(badEmail).toMatchObject({ ok: false, code: "invalid", fieldErrors: { email: "Enter a valid email address." } });
    expect((await peekLimit(buckets.signUpIp(badIp), { limit: 5, windowSeconds: 3600 })).used).toBe(0);
    expect(await mailsTo(testEmail("weak"))).toHaveLength(0);
  });

  describe("wrong passwords", () => {
    it("are refused exactly like an unknown address, and locked out after the allowed attempts", async () => {
      // Earlier tests already failed a few times for this address: allow exactly two more.
      const failedSoFar = (await peekLimit(buckets.signInEmail(email), AUTH_LIMITS.signInPerEmail)).used;
      const limits = { ...AUTH_LIMITS, signInPerEmail: { limit: failedSoFar + 2, windowSeconds: 900 } };
      const attemptIp = testIp();
      const wrong = await signIn({ email, password: "Wrong-Passw0rd!" }, { ip: attemptIp }, deps(memoryClient(), { limits }));
      const unknown = await signIn({ email: testEmail("nobody"), password: "Wrong-Passw0rd!" }, { ip: attemptIp }, deps(memoryClient(), { limits }));
      expect(wrong).toEqual({ ok: false, code: "invalid_credentials", message: "Email or password is incorrect." });
      expect(unknown).toEqual(wrong);

      const second = await signIn({ email, password: "Wrong-Passw0rd!2" }, { ip: attemptIp }, deps(memoryClient(), { limits }));
      expect(second).toEqual(wrong);

      // The third attempt is refused before it reaches the auth server, even with the right password.
      const client = memoryClient();
      const locked = await signIn({ email, password: PASSWORD }, { ip: attemptIp }, deps(client, { limits }));
      expect(locked).toMatchObject({ ok: false, code: "rate_limited" });
      if (!locked.ok) {
        expect(locked.retryAfterSeconds).toBeGreaterThan(0);
        expect(locked.message).toMatch(/too many attempts/i);
      }
      expect((await client.auth.getSession()).data.session).toBeNull();
      expect((await peekLimit(buckets.signInEmail(email), limits.signInPerEmail)).used).toBe(failedSoFar + 2);
    });

    it("are also limited per visitor address", async () => {
      const limits = { ...AUTH_LIMITS, signInPerIp: { limit: 1, windowSeconds: 900 } };
      const crowdedIp = testIp();
      await takeLimit(buckets.signInIp(crowdedIp), limits.signInPerIp);
      const refused = await signIn({ email: testEmail("crowd"), password: PASSWORD }, { ip: crowdedIp }, deps(memoryClient(), { limits }));
      expect(refused).toMatchObject({ ok: false, code: "rate_limited" });
    });
  });

  describe("password recovery", () => {
    const newPassword = `New-${PASSWORD}`;

    it("answers the same for a known and an unknown address, and emails only the known one", async () => {
      const ghost = testEmail("ghost");
      const known = await requestPasswordReset({ email }, { ip: testIp() }, deps());
      const unknown = await requestPasswordReset({ email: ghost }, { ip: testIp() }, deps());
      expect(known).toEqual({ ok: true, message: "If that address has an account, we have sent a link to choose a new password." });
      expect(unknown).toEqual(known);
      expect(await mailsTo(ghost)).toHaveLength(0);
      expect(await mailsWith(email, "Choose a new password")).toHaveLength(1);
    });

    it("takes at least the minimum time either way", async () => {
      const slow: Partial<FlowDeps> = { minDurationMs: { signUp: 0, other: 400 } };
      const started = Date.now();
      await requestPasswordReset({ email: testEmail("ghost-timing") }, { ip: testIp() }, slow);
      expect(Date.now() - started).toBeGreaterThanOrEqual(395);
    });

    it("limits requests per address and per visitor", async () => {
      const limits = { ...AUTH_LIMITS, forgotPerEmail: { limit: 1, windowSeconds: 3600 } };
      const target = testEmail("forgot-limit");
      expect((await requestPasswordReset({ email: target }, { ip: testIp() }, deps(undefined, { limits }))).ok).toBe(true);
      expect(await requestPasswordReset({ email: target }, { ip: testIp() }, deps(undefined, { limits }))).toMatchObject({ ok: false, code: "rate_limited" });

      const busyIp = testIp();
      await takeLimit(buckets.forgotIp(busyIp), { ...AUTH_LIMITS.forgotPerIp, cost: AUTH_LIMITS.forgotPerIp.limit });
      const refused = await requestPasswordReset({ email }, { ip: busyIp }, deps());
      expect(refused).toMatchObject({ ok: false, code: "rate_limited" });
      // Refused before anything was sent, and without using up the address's own allowance.
      expect(await mailsWith(email, "Choose a new password")).toHaveLength(1);
      expect((await peekLimit(buckets.forgotEmail(email), AUTH_LIMITS.forgotPerEmail)).used).toBe(1);
    });

    it("the emailed link signs in once and allows a password change", async () => {
      const mail = await latestMail(email, "Choose a new password");
      const link = confirmLinkIn(mail.Text, "recovery");
      expect(`${link.origin}${link.pathname}`).toBe(`${SITE}/auth/confirm`);
      expect(link.searchParams.get("next")).toBe("/reset-password");

      const client = memoryClient();
      // Whatever `next` says, a password link goes to the password page.
      const confirmed = await confirmLink({ tokenHash: tokenOf(link), type: "recovery", next: "https://evil.example/x" }, { ip: testIp() }, deps(client));
      expect(confirmed).toEqual({ ok: true, type: "recovery", userId, redirectTo: "/reset-password" });

      const weak = await updatePassword({ password: "short" }, { ip: testIp() }, deps(client));
      expect(weak).toMatchObject({ ok: false, code: "invalid" });
      const same = await updatePassword({ password: PASSWORD }, { ip: testIp() }, deps(client));
      expect(same).toMatchObject({ ok: false, code: "invalid" });
      if (!same.ok) expect(same.fieldErrors?.password).toMatch(/different/);

      const changed = await updatePassword({ password: newPassword }, { ip: testIp() }, deps(client));
      expect(changed).toEqual({ ok: true, redirectTo: "/welcome" });

      const reused = await confirmLink({ tokenHash: tokenOf(link), type: "recovery" }, { ip: testIp() }, deps(memoryClient()));
      expect(reused).toEqual({ ok: false, code: "expired", redirectTo: "/login?notice=link_expired" });
    });

    it("the new password works, the old one does not, and a password session cannot change it without proof", async () => {
      const session = memoryClient();
      const withNew = await signIn({ email, password: newPassword }, { ip: testIp() }, deps(session));
      expect(withNew).toMatchObject({ ok: true, userId });
      const withOld = await signIn({ email, password: PASSWORD }, { ip: testIp() }, deps(memoryClient()));
      expect(withOld).toMatchObject({ ok: false, code: "invalid_credentials" });

      const refused = await updatePassword({ password: `Third-${PASSWORD}` }, { ip: testIp() }, deps(session));
      expect(refused).toMatchObject({ ok: false, code: "recovery_required" });
      const signedOut = await updatePassword({ password: `Third-${PASSWORD}` }, { ip: testIp() }, deps(memoryClient()));
      expect(signedOut).toMatchObject({ ok: false, code: "recovery_required" });
    });

    it("refuses made-up links without asking the auth server", async () => {
      const client = memoryClient();
      const badType = await confirmLink({ tokenHash: "a".repeat(56), type: "invite" }, { ip: testIp() }, deps(client));
      const badToken = await confirmLink({ tokenHash: "../../etc/passwd", type: "signup" }, { ip: testIp() }, deps(client));
      const missing = await confirmLink({ tokenHash: null, type: null }, { ip: testIp() }, deps(client));
      for (const result of [badType, badToken, missing]) {
        expect(result).toEqual({ ok: false, code: "invalid", redirectTo: "/login?notice=link_expired" });
      }
      const limits = { ...AUTH_LIMITS, confirmPerIp: { limit: 1, windowSeconds: 600 } };
      const hammerIp = testIp();
      await takeLimit(buckets.confirmIp(hammerIp), limits.confirmPerIp);
      const limited = await confirmLink({ tokenHash: "b".repeat(56), type: "signup" }, { ip: hammerIp }, deps(client, { limits }));
      expect(limited).toEqual({ ok: false, code: "rate_limited", redirectTo: "/login?notice=link_expired" });
    });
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

    // Never overwrites what is there.
    const again = await ensureProfile(actor);
    expect(again.display_name).toBe("Ada Lovelace");
    expect(again.referral_code).toBe(results[0]?.referral_code);
    const preferences = await svc().from("email_preferences").select("digest").eq("user_id", user.id).single();
    expect(preferences.data?.digest).toBe("weekly");
    expect(await count("profiles", "user_id", user.id)).toBe(1);
    expect(await count("email_preferences", "user_id", user.id)).toBe(1);
    expect((await getProfile(actor))?.user_id).toBe(user.id);
  });

  it("validates every change and never lets a customer set fields they do not own", async () => {
    const user = await createUser("profile-rules");
    const actor = sessionActor(user);
    await ensureProfile(actor);

    const tooLong = await updateProfile(actor, { business_context: "x".repeat(2001) });
    expect(tooLong).toMatchObject({ ok: false, code: "invalid" });
    if (!tooLong.ok) expect(tooLong.fieldErrors?.business_context).toMatch(/2,000/);
    expect(await updateProfile(actor, { x_handle: "not a handle!" })).toMatchObject({ ok: false, code: "invalid" });
    expect(await updateProfile(actor, { timezone: "Mars/Olympus" })).toMatchObject({ ok: false, code: "invalid" });
    expect(await updateProfile(actor, { theme: "neon" })).toMatchObject({ ok: false, code: "invalid" });
    expect(await updateProfile(actor, { onboarding_status: "done" })).toMatchObject({ ok: false, code: "invalid" });
    for (const forbidden of [{ referral_code: "AAAAAAAA" }, { user_id: "00000000-0000-0000-0000-000000000000" }, { referred_by: user.id }, { welcome_email_sent_at: null }]) {
      expect(await updateProfile(actor, forbidden)).toMatchObject({ ok: false, code: "invalid" });
    }
    // An API key without the "write" permission cannot change the profile.
    expect(await updateProfile(sessionActor(user, { via: "api_key", scopes: ["read"] }), { theme: "dark" })).toMatchObject({ ok: false, code: "forbidden" });
    const cleared = await updateProfile(actor, { display_name: "", x_handle: "" });
    expect(cleared).toMatchObject({ ok: true, profile: { display_name: null, x_handle: null, theme: "system" } });
  });
});

describe("operator role", () => {
  it("is granted only to listed addresses that are confirmed", async () => {
    const listed = await createUser("admin");
    const listedUnconfirmed = await createUser("admin-pending", { confirmed: false });
    const member = await createUser("member");
    process.env.ADMIN_EMAILS = [adminEmailsBefore ?? "", listed.email.toUpperCase(), listedUnconfirmed.email].filter(Boolean).join(", ");

    expect(await grantAdminIfListed({ userId: member.id, email: member.email, emailVerified: true })).toBe(false);
    expect(await grantAdminIfListed({ userId: listedUnconfirmed.id, email: listedUnconfirmed.email, emailVerified: false })).toBe(false);
    expect(await isAdmin(member.id)).toBe(false);
    expect(await isAdmin(listedUnconfirmed.id)).toBe(false);

    // A customer can edit their own user metadata; claiming "verified" there changes nothing.
    const forged: User = { ...listedUnconfirmed.user, user_metadata: { email_verified: true } };
    const pretender = await actorFromUser(svc(), forged);
    expect(pretender).toMatchObject({ emailVerified: false, isAdmin: false });
    expect(await count("user_roles", "user_id", listedUnconfirmed.id)).toBe(0);

    expect(await grantAdminIfListed({ userId: listed.id, email: listed.email, emailVerified: true })).toBe(true);
    expect(await grantAdminIfListed({ userId: listed.id, email: listed.email, emailVerified: true })).toBe(true);
    expect(await isAdmin(listed.id)).toBe(true);
    expect(await count("user_roles", "user_id", listed.id)).toBe(1);
    const grants = await svc().from("audit_log").select("id").eq("actor_user_id", listed.id).eq("action", "admin.grant");
    expect(grants.data).toHaveLength(1);

    expect(await actorFromUser(svc(), listed.user)).toMatchObject({ userId: listed.id, isAdmin: true, emailVerified: true, via: "session" });
    expect(await actorFromUser(svc(), member.user)).toMatchObject({ userId: member.id, isAdmin: false });
  });
});

describe("API keys", () => {
  let owner: TestUser;
  let actor: Actor;
  let key = "";
  let keyId = "";

  it("creates a key that is shown once and stored only as a hash", async () => {
    owner = await createUser("keys");
    actor = sessionActor(owner);

    expect(await createApiKey(sessionActor(owner, { emailVerified: false }), { name: "x", scopes: ["read"] })).toMatchObject({ ok: false, code: "email_unverified" });
    expect(await createApiKey(sessionActor(owner, { via: "api_key", scopes: ["write"] }), { name: "x", scopes: ["read"] })).toMatchObject({ ok: false, code: "forbidden" });
    expect(await createApiKey(actor, { name: "", scopes: [] })).toMatchObject({ ok: false, code: "invalid" });
    expect(await createApiKey(actor, { name: "x", scopes: ["admin"] })).toMatchObject({ ok: false, code: "invalid" });

    const created = await createApiKey(actor, { name: "  CI pipeline ", scopes: ["read"] });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    key = created.key;
    keyId = created.apiKey.id;
    apiKeyIds.add(keyId);
    expect(key).toMatch(/^li_[2-9A-HJ-NP-Za-km-np-z]{8}_[2-9A-HJ-NP-Za-km-np-z]{32}$/);
    expect(created.apiKey).toMatchObject({ name: "CI pipeline", prefix: key.slice(0, 11), scopes: ["read"], createdVia: "app", revokedAt: null });

    const stored = await svc().from("api_keys").select("*").eq("id", keyId).single();
    expect(stored.data?.key_hash).toBe(createHash("sha256").update(key).digest("hex"));
    expect(JSON.stringify(stored.data)).not.toContain(key.slice(12));

    const listed = await listApiKeys(actor);
    expect(listed).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain(key.slice(12));
    expect(JSON.stringify(listed)).not.toContain(stored.data?.key_hash ?? "missing");
    const audited = await svc().from("audit_log").select("detail").eq("actor_user_id", owner.id).eq("action", "api_key.create");
    expect(JSON.stringify(audited.data)).not.toContain(key.slice(12));
  });

  it("accepts the key with the right permission, in either header", async () => {
    const viaBearer = await actorFromApiKey(apiRequest({ authorization: `Bearer ${key}` }), "read");
    expect(viaBearer).toMatchObject({ userId: owner.id, email: owner.email, emailVerified: true, via: "api_key", scopes: ["read"], isAdmin: false });
    const limit = apiRateLimit(viaBearer);
    expect(limit?.limit).toBeGreaterThan(0);
    expect(limit?.remaining).toBeLessThan(limit?.limit ?? 0);

    const viaHeader = await actorFromApiKey(apiRequest({ "x-api-key": key }), "read");
    expect(viaHeader.userId).toBe(owner.id);
    const used = await svc().from("api_keys").select("last_used_at").eq("id", keyId).single();
    expect(used.data?.last_used_at).toBeTruthy();
  });

  it("refuses a missing permission with 403 and anything that is not a live key with 401", async () => {
    const wrongScope = await apiFailure(() => actorFromApiKey(apiRequest({ authorization: `Bearer ${key}` }), "research"));
    expect(wrongScope.status).toBe(403);
    expect(wrongScope.code).toBe("forbidden");
    expect(wrongScope.message).not.toContain(key);

    const attempts: Record<string, string>[] = [
      {},
      { authorization: "Bearer nonsense" },
      { authorization: `Basic ${key}` },
      { authorization: `Bearer ${generateApiKey().key}` },
      { authorization: `Bearer ${key.slice(0, -1)}` },
      { authorization: `Bearer ${key.slice(0, -1)}${key.endsWith("2") ? "3" : "2"}` },
      { "x-api-key": "' OR 1=1 --" },
    ];
    for (const headers of attempts) {
      const failure = await apiFailure(() => actorFromApiKey(apiRequest(headers), "read"));
      expect(failure.status, JSON.stringify(Object.keys(headers))).toBe(401);
      expect(failure.code).toBe("unauthorized");
    }
  });

  it("allows only so many requests a minute per key", async () => {
    const policy = await getPolicy({ fresh: true });
    const limit = policy.usage.apiRequestsPerMinute;
    // Stay clear of the minute boundary, where the counter starts again.
    const intoMinute = Date.now() % 60_000;
    if (intoMinute > 55_000) await new Promise((resolve) => setTimeout(resolve, 60_500 - intoMinute));
    await takeLimit(buckets.apiKey(keyId), { limit: limit * 2, windowSeconds: 60, cost: limit });

    const limited = await apiFailure(() => actorFromApiKey(apiRequest({ authorization: `Bearer ${key}` }), "read"));
    expect(limited.status).toBe(429);
    expect(limited.code).toBe("rate_limited");
    expect(limited.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(limited.retryAfterSeconds).toBeLessThanOrEqual(60);

    await svc().from("rate_limits").delete().eq("bucket", buckets.apiKey(keyId));
    expect((await actorFromApiKey(apiRequest({ authorization: `Bearer ${key}` }), "read")).userId).toBe(owner.id);
  });

  it("stops at ten live keys, and revoking is immediate and only for the owner", async () => {
    const stranger = await createUser("keys-stranger");
    expect(await revokeApiKey(sessionActor(stranger), keyId)).toEqual({ ok: false, code: "not_found", message: "That API key could not be found." });
    expect(await revokeApiKey(actor, "not-a-uuid")).toMatchObject({ ok: false, code: "not_found" });
    expect((await actorFromApiKey(apiRequest({ authorization: `Bearer ${key}` }), "read")).userId).toBe(owner.id);
    expect(await listApiKeys(sessionActor(stranger))).toHaveLength(0);

    for (let i = 1; i < MAX_LIVE_API_KEYS; i += 1) {
      const extra = await createApiKey(actor, { name: `Key ${i}`, scopes: ["read", "write", "research"] });
      expect(extra.ok).toBe(true);
      if (extra.ok) apiKeyIds.add(extra.apiKey.id);
    }
    expect(await createApiKey(actor, { name: "One too many", scopes: ["read"] })).toMatchObject({ ok: false, code: "limit_reached" });
    expect(await count("api_keys", "user_id", owner.id)).toBe(MAX_LIVE_API_KEYS);

    expect(await revokeApiKey(actor, keyId)).toEqual({ ok: true });
    const revoked = await apiFailure(() => actorFromApiKey(apiRequest({ authorization: `Bearer ${key}` }), "read"));
    expect(revoked.status).toBe(401);
    expect(revoked.message).toMatch(/revoked/);
    // Revoking again is harmless, and frees a place.
    expect(await revokeApiKey(actor, keyId)).toEqual({ ok: true });
    const replacement = await createApiKey(actor, { name: "Replacement", scopes: ["read"], expiresAt: new Date(Date.now() + 2500) });
    expect(replacement.ok).toBe(true);
    if (!replacement.ok) return;
    apiKeyIds.add(replacement.apiKey.id);
    expect((await actorFromApiKey(apiRequest({ authorization: `Bearer ${replacement.key}` }), "read")).userId).toBe(owner.id);
    await new Promise((resolve) => setTimeout(resolve, 2800));
    const expired = await apiFailure(() => actorFromApiKey(apiRequest({ authorization: `Bearer ${replacement.key}` }), "read"));
    expect(expired.status).toBe(401);
    expect(expired.message).toMatch(/expired/);
  });
});

describe("daily allowances", () => {
  it("count per customer per UTC day and stop at the limit", async () => {
    const user = await createUser("usage");
    const other = await createUser("usage-other");
    const actor = sessionActor(user);
    const policy = await getPolicy({ fresh: true });
    const limit = policy.usage.deepResearchPerDay;
    expect(limit).toBeGreaterThan(0);
    expect(limit).toBeLessThan(50);

    const before = await checkAllowance(actor, "deepResearch");
    expect(before).toMatchObject({ allowed: true, limit, used: 0, remaining: limit, message: null });
    for (let i = 1; i <= limit; i += 1) {
      expect(await consumeAllowance(actor, "deepResearch")).toMatchObject({ allowed: true, used: i, remaining: limit - i });
    }
    // Looking does not use anything.
    expect(await checkAllowance(actor, "deepResearch")).toMatchObject({ allowed: false, used: limit, remaining: 0 });
    expect(await checkAllowance(actor, "deepResearch")).toMatchObject({ used: limit });

    const refused = await consumeAllowance(actor, "deepResearch");
    expect(refused).toMatchObject({ allowed: false, used: limit, remaining: 0, message: allowanceMessage("deepResearch", limit) });
    expect(refused.message).toMatch(/reset.* at midnight UTC/);
    expect(refused.resetAt.getTime()).toBeGreaterThan(Date.now());
    expect(refused.resetAt.getTime() % 86_400_000).toBe(0);
    expect(refused.resetAt.getTime() - Date.now()).toBeLessThanOrEqual(86_400_000);

    // Other kinds and other customers have their own counters.
    expect(await checkAllowance(actor, "research")).toMatchObject({ allowed: true, used: 0 });
    expect(await checkAllowance(sessionActor(other), "deepResearch")).toMatchObject({ allowed: true, used: 0 });

    await refundAllowance(actor, "deepResearch");
    expect(await consumeAllowance(actor, "deepResearch")).toMatchObject({ allowed: true, used: limit });

    // Operators have no daily limit.
    expect(await consumeAllowance(sessionActor(user, { isAdmin: true }), "deepResearch")).toMatchObject({ allowed: true, limit: null, remaining: null });
  });

  it("adds the referral bonus to research for each confirmed referral", async () => {
    const referrer = await createUser("bonus");
    const friend = await createUser("bonus-friend");
    const actor = sessionActor(referrer);
    const code = (await ensureProfile(actor)).referral_code;
    referralCodes.add(code);
    await ensureProfile(sessionActor(friend));
    const policy = await getPolicy({ fresh: true });
    expect(await dailyLimit(actor, "research")).toBe(policy.usage.researchPerDay);

    expect(await attachReferral(referrer.id, code)).toBe(false); // nobody refers themself
    expect(await attachReferral(friend.id, "ZZZZ9999")).toBe(false); // unknown code
    expect(await attachReferral(friend.id, code)).toBe(true);
    expect(await attachReferral(friend.id, code)).toBe(false); // only once
    // Not confirmed yet: no bonus.
    expect(await dailyLimit(actor, "research")).toBe(policy.usage.researchPerDay);
    await svc().from("referrals").update({ status: "verified", verified_at: new Date().toISOString() }).eq("referred_user_id", friend.id);
    expect(await dailyLimit(actor, "research")).toBe(policy.usage.researchPerDay + policy.usage.referralBonusResearch);
    expect(await dailyLimit(actor, "drafts")).toBe(policy.usage.draftsPerDay);
  });

  it("counts visits to a referral link, a few per visitor at most", async () => {
    const referrer = await createUser("visits");
    const code = (await ensureProfile(sessionActor(referrer))).referral_code;
    referralCodes.add(code);
    const visitor = testIp();
    await recordReferralVisit(code, visitor);
    await recordReferralVisit(code.toLowerCase(), visitor);
    await recordReferralVisit("ZZZZ9999", visitor);
    const visits = await svc().from("referral_visits").select("code, visits").eq("code", code);
    expect(visits.data).toEqual([{ code, visits: 2 }]);
    expect((await svc().from("referral_visits").select("code").eq("code", "ZZZZ9999")).data).toEqual([]);

    const eager = testIp();
    await takeLimit(buckets.referralVisitIp(eager), { ...AUTH_LIMITS.referralVisitPerIp, cost: AUTH_LIMITS.referralVisitPerIp.limit });
    await recordReferralVisit(code, eager);
    expect((await svc().from("referral_visits").select("visits").eq("code", code).single()).data?.visits).toBe(2);
  });
});

describe("email sending and unsubscribe", () => {
  it("sends optional email only while the customer wants it, with a working one-click unsubscribe", async () => {
    const user = await createUser("mail");
    await ensureProfile(sessionActor(user));
    const mail = researchComplete({ title: "Hooks that work <b>", headline: "Three patterns stood out", summaryLines: ["One", "Two"], url: `${SITE}/research/1` });
    const input = { to: user.email, subject: mail.subject, html: mail.html, text: mail.text, kind: "research_complete", userId: user.id, essential: false, unsubscribe: { userId: user.id, category: "research_complete" as const } };

    expect(await sendEmail({ ...input, dedupeKey: `run:${suffix}` })).toMatchObject({ status: "sent" });
    expect(await sendEmail({ ...input, dedupeKey: `run:${suffix}` })).toEqual({ status: "skipped", reason: "duplicate" });

    const delivered = await latestMail(user.email, "Your research is ready");
    expect(delivered.HTML).toContain("Hooks that work &lt;b&gt;");
    expect(delivered.HTML).not.toContain("[[UNSUBSCRIBE_URL]]");
    const unsubscribe = (delivered.Text.match(/https?:\/\/\S+\/email\/unsubscribe\?token=\S+/) ?? [])[0];
    expect(unsubscribe).toBeTruthy();
    const headers = await mailHeaders(delivered.ID);
    expect(headers["List-Unsubscribe"]).toEqual([`<${unsubscribe}>`]);
    expect(headers["List-Unsubscribe-Post"]).toEqual(["List-Unsubscribe=One-Click"]);

    const claim = verifyUnsubscribeToken(new URL(unsubscribe ?? "").searchParams.get("token"));
    expect(claim).toMatchObject({ userId: user.id, category: "research_complete" });
    if (!claim) return;
    expect(await applyUnsubscribe(claim)).toBe(true);
    expect(await applyUnsubscribe(claim)).toBe(true);
    const preferences = await svc().from("email_preferences").select("research_complete, unsubscribed_all, digest").eq("user_id", user.id).single();
    expect(preferences.data).toEqual({ research_complete: false, unsubscribed_all: false, digest: "off" });

    expect(await sendEmail(input)).toEqual({ status: "skipped", reason: "preferences" });
    // Content alerts are off until the customer turns them on.
    const alert = contentAlert({ title: "A new format", line: "Worth a look", url: `${SITE}/today` });
    expect(await sendEmail({ to: user.email, subject: alert.subject, html: alert.html, text: alert.text, kind: "content_alert", essential: false, unsubscribe: { userId: user.id, category: "content_alerts" } })).toEqual({ status: "skipped", reason: "preferences" });
    // Optional email without unsubscribe details is refused; essential email ignores preferences.
    expect(await sendEmail({ to: user.email, subject: "x", html: "<p>x</p>", text: "x", kind: REFUSED_KIND, userId: user.id, essential: false })).toEqual({ status: "skipped", reason: "invalid" });
    await applyUnsubscribe({ userId: user.id, category: "all" });
    expect(await sendEmail({ to: user.email, subject: "About your account", html: "<p>Hello</p>", text: "Hello", kind: "account_notice", userId: user.id, essential: true })).toMatchObject({ status: "sent" });
    expect(await mailsWith(user.email, "Your research is ready")).toHaveLength(1);

    const log = await svc().from("email_log").select("*").eq("user_id", user.id).order("created_at");
    expect(log.data?.map((row) => `${row.kind}:${row.status}`)).toEqual([
      "research_complete:sent",
      "research_complete:skipped",
      "content_alert:skipped",
      `${REFUSED_KIND}:skipped`,
      "account_notice:sent",
    ]);
    // The log never holds the body of an email.
    expect(JSON.stringify(log.data)).not.toContain("Three patterns stood out");
    expect(JSON.stringify(log.data)).not.toContain("token=");
  });
});

describe("account deletion", () => {
  it("needs the password again, removes the customer's data and the account, and keeps everyone else's", async () => {
    const doomed = await createUser("doomed");
    const friend = await createUser("doomed-friend");
    const bystander = await createUser("bystander");
    const actor = sessionActor(doomed);
    const code = (await ensureProfile(actor)).referral_code;
    referralCodes.add(code);
    await ensureProfile(sessionActor(friend));
    await ensureProfile(sessionActor(bystander));
    expect(await attachReferral(friend.id, code)).toBe(true);
    await recordReferralVisit(code, testIp());

    const db = svc();
    const created = await createApiKey(actor, { name: "To be removed", scopes: ["read"] });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    apiKeyIds.add(created.apiKey.id);
    const session = await db.from("research_sessions").insert({ user_id: doomed.id }).select("id").single();
    expect(session.error).toBeNull();
    const sessionId = session.data?.id ?? "";
    const run = await db.from("research_runs").insert({ user_id: doomed.id, session_id: sessionId, origin: "user", question: `Deletion test ${suffix}` }).select("id").single();
    expect(run.error).toBeNull();
    const runId = run.data?.id ?? "";
    expect((await db.from("run_searches").insert({ run_id: runId, angle: { key: "a" } })).error).toBeNull();
    expect((await db.from("watchlists").insert({ user_id: doomed.id, name: `Watch ${suffix}` })).error).toBeNull();
    expect((await db.from("saved_items").insert({ user_id: doomed.id, kind: "research", session_id: sessionId })).error).toBeNull();
    await consumeAllowance(actor, "research");
    const bystanderSession = await db.from("research_sessions").insert({ user_id: bystander.id }).select("id").single();
    expect(bystanderSession.error).toBeNull();

    // The session comes from a one-time link, as it would in a browser; the password is asked again on top.
    const jar = new Map<string, string>();
    const client = cookieClient(jar);
    const signedIn = await confirmLink({ tokenHash: await magicToken(doomed.email), type: "magiclink", next: "/saved?tab=posts" }, { ip: testIp() }, deps(client));
    expect(signedIn).toMatchObject({ ok: true, userId: doomed.id, redirectTo: "/saved?tab=posts" });
    expect([...jar.keys()].some(isSessionCookieName)).toBe(true);
    await latestMail(doomed.email, "Welcome to Legiit Intelligence");

    expect(await deleteAccount({ password: "" }, { ip: testIp() }, deps(client))).toMatchObject({ ok: false, code: "invalid" });
    expect(await deleteAccount({ password: PASSWORD }, { ip: testIp() }, deps(memoryClient()))).toMatchObject({ ok: false, code: "not_signed_in" });
    const wrong = await deleteAccount({ password: `Wrong-${PASSWORD}` }, { ip: testIp() }, deps(client));
    expect(wrong).toMatchObject({ ok: false, code: "wrong_password" });
    expect(await count("profiles", "user_id", doomed.id)).toBe(1);
    expect(await accountOf(doomed.id)).not.toBeNull();

    const deleted = await deleteAccount({ password: PASSWORD }, { ip: testIp() }, deps(client));
    expect(deleted).toEqual({ ok: true, redirectTo: "/login?notice=account_deleted" });

    for (const table of ["profiles", "email_preferences", "api_keys", "research_sessions", "research_runs", "watchlists", "saved_items", "user_roles"] as const) {
      expect(await count(table, "user_id", doomed.id), table).toBe(0);
    }
    expect(await count("run_searches", "run_id", runId)).toBe(0);
    expect((await db.from("referrals").select("id").or(`referrer_user_id.eq.${doomed.id},referred_user_id.eq.${doomed.id}`)).data).toEqual([]);
    expect((await db.from("referral_visits").select("code").eq("code", code)).data).toEqual([]);
    expect((await db.from("profiles").select("referred_by").eq("user_id", friend.id).single()).data?.referred_by).toBeNull();
    expect((await db.from("rate_limits").select("bucket").like("bucket", `%${doomed.id}%`)).data).toEqual([]);
    expect((await db.from("audit_log").select("id").eq("actor_user_id", doomed.id)).data).toEqual([]);
    expect((await db.from("email_log").select("id").eq("to_email", doomed.email)).data).toEqual([]);
    expect(await accountOf(doomed.id)).toBeNull();
    // The API key died with the account, and the browser session is gone.
    expect((await apiFailure(() => actorFromApiKey(apiRequest({ authorization: `Bearer ${created.key}` }), "read"))).status).toBe(401);
    expect([...jar.keys()].filter(isSessionCookieName)).toEqual([]);
    expect((await client.auth.getUser()).data.user).toBeNull();

    // The goodbye email is sent, and its log entry no longer names the address.
    const goodbye = await latestMail(doomed.email, "account has been deleted");
    expect(goodbye.Text).toMatch(/deleted your account/);
    const trace = await db.from("email_log").select("to_email, user_id, status").eq("kind", "account_deleted").gte("created_at", startedAt);
    expect(trace.data).toEqual([{ to_email: "(removed)", user_id: null, status: "sent" }]);

    // Nobody else lost anything.
    expect(await count("profiles", "user_id", bystander.id)).toBe(1);
    expect(await count("research_sessions", "user_id", bystander.id)).toBe(1);
    expect(await count("profiles", "user_id", friend.id)).toBe(1);
    expect(await accountOf(friend.id)).not.toBeNull();
  });
});

describe("two customers through the public API", () => {
  it("A reads and changes only A's rows, and a visitor without an account reads nothing", async () => {
    const a = await createUser("iso-a");
    const b = await createUser("iso-b");
    const db = svc();
    for (const user of [a, b]) {
      const actor = sessionActor(user);
      await ensureProfile(actor);
      const created = await createApiKey(actor, { name: `Key of ${user.email}`, scopes: ["read"] });
      if (created.ok) apiKeyIds.add(created.apiKey.id);
      expect((await db.from("watchlists").insert({ user_id: user.id, name: `List ${suffix}` })).error).toBeNull();
      expect((await db.from("research_sessions").insert({ user_id: user.id })).error).toBeNull();
    }
    await db.from("profiles").update({ display_name: "Customer B", business_context: "B's private notes" }).eq("user_id", b.id);
    expect(await attachReferral(b.id, (await ensureProfile(sessionActor(a))).referral_code)).toBe(true);

    // A's own access token, obtained the way the app does it; an unsafe `next` is ignored on the way.
    const client = memoryClient();
    const signedIn = await confirmLink({ tokenHash: await magicToken(a.email), type: "magiclink", next: "//evil.example/steal" }, { ip: testIp() }, deps(client));
    expect(signedIn).toMatchObject({ ok: true, userId: a.id, redirectTo: "/welcome" });
    const token = (await client.auth.getSession()).data.session?.access_token ?? "";
    expect(token.split(".")).toHaveLength(3);

    // --- reading
    const ownProfile = await rest("profiles?select=*", token);
    expect(ownProfile.status).toBe(200);
    expect(rowsOf(ownProfile).map((row) => row.user_id)).toEqual([a.id]);
    expect(rowsOf(await rest(`profiles?select=*&user_id=eq.${b.id}`, token))).toEqual([]);
    expect(rowsOf(await rest(`profiles?select=display_name,business_context&display_name=eq.Customer%20B`, token))).toEqual([]);

    const ownPreferences = await rest("email_preferences?select=user_id", token);
    expect(rowsOf(ownPreferences)).toEqual([{ user_id: a.id }]);
    expect(rowsOf(await rest(`email_preferences?select=*&user_id=eq.${b.id}`, token))).toEqual([]);

    const ownKeys = await rest("api_keys?select=id,user_id,prefix", token);
    expect(ownKeys.status).toBe(200);
    expect(rowsOf(ownKeys).map((row) => row.user_id)).toEqual([a.id]);
    expect(rowsOf(await rest(`api_keys?select=id,user_id&user_id=eq.${b.id}`, token))).toEqual([]);
    // Nobody reads key hashes through the API, not even their own.
    expect((await rest("api_keys?select=key_hash", token)).status).toBeGreaterThanOrEqual(400);
    expect((await rest("api_keys?select=*", token)).status).toBeGreaterThanOrEqual(400);

    expect(rowsOf(await rest("watchlists?select=user_id", token)).map((row) => row.user_id)).toEqual([a.id]);
    expect(rowsOf(await rest("research_sessions?select=user_id", token)).map((row) => row.user_id)).toEqual([a.id]);
    // A sees the referral they made, without learning who it was.
    const referrals = await rest("referrals?select=*", token);
    expect(referrals.status).toBeGreaterThanOrEqual(400);
    const ownReferrals = await rest("referrals?select=referrer_user_id,status", token);
    expect(rowsOf(ownReferrals)).toEqual([{ referrer_user_id: a.id, status: "signed_up" }]);
    expect((await rest("referrals?select=referred_user_id", token)).status).toBeGreaterThanOrEqual(400);

    // --- writing
    const hijack = await rest(`profiles?user_id=eq.${b.id}`, token, { method: "PATCH", body: { display_name: "Hacked" }, prefer: "return=representation" });
    expect(rowsOf(hijack)).toEqual([]);
    const sweep = await rest("profiles?user_id=not.is.null", token, { method: "PATCH", body: { display_name: "Swept" }, prefer: "return=representation" });
    expect(rowsOf(sweep).map((row) => row.user_id)).toEqual([a.id]);
    expect((await db.from("profiles").select("display_name, business_context").eq("user_id", b.id).single()).data).toEqual({ display_name: "Customer B", business_context: "B's private notes" });

    const optOut = await rest(`email_preferences?user_id=eq.${b.id}`, token, { method: "PATCH", body: { unsubscribed_all: true }, prefer: "return=representation" });
    expect(rowsOf(optOut)).toEqual([]);
    expect((await db.from("email_preferences").select("unsubscribed_all").eq("user_id", b.id).single()).data?.unsubscribed_all).toBe(false);

    // Fields a customer must not set, even on their own row.
    for (const body of [{ referral_code: "AAAAAAAA" }, { referred_by: b.id }, { welcome_email_sent_at: null }, { user_id: b.id }]) {
      const result = await rest(`profiles?user_id=eq.${a.id}`, token, { method: "PATCH", body, prefer: "return=representation" });
      expect(result.status, JSON.stringify(body)).toBeGreaterThanOrEqual(400);
    }
    expect((await rest("api_keys", token, { method: "POST", body: { user_id: a.id, name: "x", prefix: "li_AAAAAAAA", key_hash: "0".repeat(64), scopes: ["read"] } })).status).toBeGreaterThanOrEqual(400);
    expect((await rest(`api_keys?user_id=eq.${b.id}`, token, { method: "DELETE" })).status).toBeGreaterThanOrEqual(400);
    expect((await rest("user_roles", token, { method: "POST", body: { user_id: a.id, role: "admin" } })).status).toBeGreaterThanOrEqual(400);
    expect((await rest("profiles", token, { method: "POST", body: { user_id: a.id } })).status).toBeGreaterThanOrEqual(400);
    expect(rowsOf(await rest(`watchlists?user_id=eq.${b.id}`, token, { method: "DELETE", prefer: "return=representation" }))).toEqual([]);
    expect((await rest("watchlists", token, { method: "POST", body: { user_id: b.id, name: "Planted" }, prefer: "return=representation" })).status).toBeGreaterThanOrEqual(400);
    expect(await count("watchlists", "user_id", b.id)).toBe(1);
    expect(await count("api_keys", "user_id", b.id)).toBe(1);
    expect(await count("user_roles", "user_id", a.id)).toBe(0);

    // --- tables and functions that are not for customers at all
    for (const table of ["provider_calls", "jobs", "settings", "posts", "user_roles", "rate_limits", "email_log", "audit_log", "system_events", "referral_visits"]) {
      const result = await rest(`${table}?select=*&limit=5`, token);
      expect(result.status, table).toBeGreaterThanOrEqual(400);
      expect(rowsOf(result), table).toEqual([]);
    }
    const reset = await rest("rpc/take_rate_limit", token, { method: "POST", body: { p_bucket: buckets.signInEmail(b.email), p_window_seconds: 900, p_limit: 1, p_cost: -5 } });
    expect(reset.status).toBeGreaterThanOrEqual(400);

    // --- a visitor without an account
    const anon = env.supabaseAnonKey();
    for (const table of ["profiles", "email_preferences", "api_keys", "watchlists", "research_sessions", "referrals", "provider_calls", "jobs", "settings", "posts", "user_roles"]) {
      const result = await rest(`${table}?select=*&limit=5`, anon);
      expect(readNothing(result), table).toBe(true);
      expect(result.status, table).toBeGreaterThanOrEqual(400);
    }
    expect((await rest(`profiles?user_id=eq.${a.id}`, anon, { method: "PATCH", body: { display_name: "Anon" } })).status).toBeGreaterThanOrEqual(400);
    expect((await db.from("profiles").select("display_name").eq("user_id", a.id).single()).data?.display_name).toBe("Swept");
  });
});

describe("the unsubscribe address", () => {
  it("changes nothing on GET, unsubscribes on a one-click POST, and limits requests per visitor", async () => {
    const user = await createUser("unsubscribe");
    await ensureProfile(sessionActor(user));
    await svc().from("email_preferences").update({ digest: "weekly" }).eq("user_id", user.id);
    const preferences = async () => (await svc().from("email_preferences").select("digest, unsubscribed_all, research_complete").eq("user_id", user.id).single()).data;
    const ip = testIp();
    const token = signUnsubscribeToken(user.id, "digest");
    const url = `${SITE}/email/unsubscribe?token=${token}`;
    const post = (target: string, body = "List-Unsubscribe=One-Click", from = ip) =>
      unsubscribePost(new NextRequest(target, { method: "POST", headers: { "x-forwarded-for": from, "content-type": "application/x-www-form-urlencoded" }, body }));

    // A person (or a mail scanner) opening the link: nothing changes, the preferences page is shown.
    expect(await redirectOf(() => unsubscribeGet(new NextRequest(url)))).toBe(`/email/preferences?token=${encodeURIComponent(token)}`);
    expect(await redirectOf(() => unsubscribeGet(new NextRequest(`${url}x`)))).toBe("/email/preferences?notice=invalid_link");
    expect(await redirectOf(() => unsubscribeGet(new NextRequest(`${SITE}/email/unsubscribe`)))).toBe("/email/preferences?notice=invalid_link");
    expect(await preferences()).toEqual({ digest: "weekly", unsubscribed_all: false, research_complete: true });

    // A token that was altered, or made for someone else's secret, does nothing.
    const altered = await post(`${url.slice(0, -1)}${url.endsWith("A") ? "B" : "A"}`);
    expect(altered.status).toBe(400);
    expect(await altered.text()).toMatch(/not valid/);
    expect((await post(`${SITE}/email/unsubscribe`)).status).toBe(400);
    expect(await preferences()).toEqual({ digest: "weekly", unsubscribed_all: false, research_complete: true });

    // The mail provider's one-click request (RFC 8058): no cookie, no sign-in, only the signed token.
    const done = await post(url);
    expect(done.status).toBe(200);
    expect(done.headers.get("cache-control")).toBe("no-store");
    expect(await done.text()).toMatch(/You have been unsubscribed/);
    expect(await preferences()).toEqual({ digest: "off", unsubscribed_all: false, research_complete: true });
    expect((await post(url)).status).toBe(200);

    // Our own preferences form may send the token in the body instead.
    const everything = await post(`${SITE}/email/unsubscribe`, new URLSearchParams({ token: signUnsubscribeToken(user.id, "all") }).toString());
    expect(everything.status).toBe(200);
    expect(await preferences()).toEqual({ digest: "off", unsubscribed_all: true, research_complete: true });

    const busyIp = testIp();
    await takeLimit(buckets.unsubscribeIp(busyIp), { ...AUTH_LIMITS.unsubscribePerIp, cost: AUTH_LIMITS.unsubscribePerIp.limit });
    const limited = await post(`${SITE}/email/unsubscribe?token=${signUnsubscribeToken(user.id, "research_complete")}`, undefined, busyIp);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await preferences())?.research_complete).toBe(true);
  });
});

describe("the forms and the emailed links, end to end", () => {
  it("signs up, confirms by link, signs out, signs in, chooses a new password and deletes the account", async () => {
    const ip = testIp();
    const email = testEmail("journey");
    const newPassword = `Journey-${PASSWORD}`;
    const referrer = await createUser("journey-referrer");
    const code = (await ensureProfile(sessionActor(referrer))).referral_code;
    referralCodes.add(code);
    openBrowser(ip);
    // The cookie the proxy sets when someone arrives through a referral link.
    browser.cookies.set("li_ref", code);

    // --- sign-up form
    const mismatch = await signUpAction(IDLE_FORM_STATE, formOf({ email, password: PASSWORD, confirmPassword: `${PASSWORD}x` }));
    expect(mismatch).toEqual({ status: "error", code: "invalid", message: "Please check the highlighted fields.", fieldErrors: { confirmPassword: "The two passwords do not match." }, values: { email } });
    const weak = await signUpAction(IDLE_FORM_STATE, formOf({ email: "not-an-email", password: "short" }));
    expect(weak).toMatchObject({ status: "error", code: "invalid", fieldErrors: { email: "Enter a valid email address.", password: "Use at least 10 characters." }, values: { email: "not-an-email" } });

    const signedUp = await signUpAction(IDLE_FORM_STATE, formOf({ email: `  ${email.toUpperCase()}  `, password: PASSWORD, confirmPassword: PASSWORD }));
    expect(signedUp).toEqual({ status: "success", message: "Check your email. We have sent a link to finish setting up your account.", values: { email: email.toUpperCase() } });
    // The email is sent after the response, so its duration says nothing about the address.
    expect(browser.afterResponse.length).toBeGreaterThan(0);
    await afterResponse();
    const confirm = confirmLinkIn((await latestMail(email, "Confirm your email")).Text, "signup");

    // --- the link in the email
    const probe = confirmHead();
    expect(probe.status).toBe(200);
    expect(probe.headers.get("cache-control")).toBe("no-store");
    expect(await redirectOf(() => confirmGet(new NextRequest(`${SITE}/auth/confirm?token_hash=nope&type=signup&next=/today`, { headers: browser.headers })))).toBe("/login?notice=link_expired");
    expect([...browser.cookies.keys()].filter(isSessionCookieName)).toEqual([]);

    // A HEAD probe did not use the link up: following it signs this browser in.
    expect(await redirectOf(() => confirmGet(new NextRequest(confirm, { headers: browser.headers })))).toBe("/welcome");
    expect([...browser.cookies.keys()].some(isSessionCookieName)).toBe(true);
    const signedInUser = (await (await userClient()).auth.getUser()).data.user;
    expect(signedInUser?.email).toBe(email);
    expect(signedInUser?.email_confirmed_at).toBeTruthy();
    const userId = signedInUser?.id ?? "";
    userIds.add(userId);
    await afterResponse();
    await latestMail(email, "Welcome to Legiit Intelligence");
    expect((await svc().from("referrals").select("referrer_user_id, status").eq("referred_user_id", userId)).data).toEqual([{ referrer_user_id: referrer.id, status: "verified" }]);

    // --- sign out
    expect(await redirectOf(() => signOutAction())).toBe("/login?notice=signed_out");
    expect([...browser.cookies.keys()].filter(isSessionCookieName)).toEqual([]);
    expect((await (await userClient()).auth.getUser()).data.user).toBeNull();

    // --- sign-in form: where to go next never leaves this site
    const blank = await signInAction(IDLE_FORM_STATE, formOf({ email, password: "" }));
    expect(blank).toMatchObject({ status: "error", code: "invalid", fieldErrors: { password: "Enter your password." }, values: { email } });
    expect(await redirectOf(() => signInAction(IDLE_FORM_STATE, formOf({ email, password: PASSWORD, next: "https://evil.example/steal" })))).toBe("/welcome");
    expect((await (await userClient()).auth.getUser()).data.user?.id).toBe(userId);
    // A session opened with a password cannot set a new one without the current password.
    const noProof = await resetPasswordAction(IDLE_FORM_STATE, formOf({ password: newPassword, confirmPassword: newPassword }));
    expect(noProof).toMatchObject({ status: "error", code: "recovery_required" });

    // --- forgot password, from a browser that is not signed in
    openBrowser(ip);
    const forgot = await forgotPasswordAction(IDLE_FORM_STATE, formOf({ email }));
    expect(forgot).toEqual({ status: "success", message: "If that address has an account, we have sent a link to choose a new password.", values: { email } });
    await afterResponse();
    const recovery = confirmLinkIn((await latestMail(email, "Choose a new password")).Text, "recovery");
    expect(await redirectOf(() => confirmGet(new NextRequest(recovery, { headers: browser.headers })))).toBe("/reset-password");

    const unequal = await resetPasswordAction(IDLE_FORM_STATE, formOf({ password: newPassword, confirmPassword: PASSWORD }));
    expect(unequal).toEqual({ status: "error", code: "invalid", message: "Please check the highlighted fields.", fieldErrors: { confirmPassword: "The two passwords do not match." }, values: {} });
    expect(await redirectOf(() => resetPasswordAction(IDLE_FORM_STATE, formOf({ password: newPassword, confirmPassword: newPassword })))).toBe("/welcome");
    const audited = await svc().from("audit_log").select("action, detail").eq("actor_user_id", userId).eq("action", "account.password_change");
    expect(audited.data).toEqual([{ action: "account.password_change", detail: { via: "email_link" } }]);

    // --- delete the account: the new password is asked again, then everything is gone
    const refused = await deleteAccountAction(IDLE_FORM_STATE, formOf({ password: "" }));
    expect(refused).toMatchObject({ status: "error", code: "invalid", fieldErrors: { password: "Enter your password to confirm." } });
    expect(await redirectOf(() => deleteAccountAction(IDLE_FORM_STATE, formOf({ password: newPassword })))).toBe("/login?notice=account_deleted");
    expect([...browser.cookies.keys()].filter(isSessionCookieName)).toEqual([]);
    expect(await accountOf(userId)).toBeNull();
    expect(await count("profiles", "user_id", userId)).toBe(0);
    await afterResponse();
    await latestMail(email, "account has been deleted");
  });
});

describe("the proxy", () => {
  const origin = "http://127.0.0.1:3000";
  const waiting: Promise<unknown>[] = [];
  const event = { waitUntil: (work: Promise<unknown>) => void waiting.push(work) } as unknown as NextFetchEvent;
  const forwardedPath = (response: Response) => response.headers.get("x-middleware-request-x-li-path");

  it("passes the requested path on, ignores a forged one, and leaves machine endpoints and files alone", async () => {
    const page = await proxy(new NextRequest(`${origin}/research/abc?tab=sources&_rsc=1x2y3`, { headers: { "x-li-path": "https://evil.example/" } }), event);
    expect(page.status).toBe(200);
    expect(forwardedPath(page)).toBe("/research/abc?tab=sources");
    expect(page.cookies.getAll()).toEqual([]);

    for (const path of ["/api/v1/library", "/api/cron/tick", "/api/worker/run", "/api/mcp", "/_next/static/chunks/main.js", "/logo.png", "/robots.txt"]) {
      const skipped = await proxy(new NextRequest(`${origin}${path}`, { headers: { cookie: `${SESSION_COOKIE_NAME}=base64-bm90LWEtc2Vzc2lvbg` } }), event);
      expect(forwardedPath(skipped), path).toBeNull();
      expect(skipped.cookies.getAll(), path).toEqual([]);
    }
    // Application endpoints that use the browser session are not skipped.
    expect(forwardedPath(await proxy(new NextRequest(`${origin}/api/app/runs/1`), event))).toBe("/api/app/runs/1");
  });

  it("never fails a request over a broken session cookie", async () => {
    const response = await proxy(new NextRequest(`${origin}/today`, { headers: { cookie: `${SESSION_COOKIE_NAME}=base64-bm90LWEtc2Vzc2lvbg; other=1` } }), event);
    expect(response.status).toBe(200);
    expect(forwardedPath(response)).toBe("/today");
  });

  it("remembers a referral code for 30 days and counts the visit in the background", async () => {
    const referrer = await createUser("proxy-ref");
    const code = (await ensureProfile(sessionActor(referrer))).referral_code;
    referralCodes.add(code);
    const visitor = testIp();
    waiting.length = 0;

    const response = await proxy(new NextRequest(`${origin}/?ref=${code.toLowerCase()}`, { headers: { accept: "text/html", "sec-fetch-dest": "document", "x-forwarded-for": `${visitor}, 10.0.0.1` } }), event);
    expect(response.cookies.get("li_ref")).toMatchObject({ name: "li_ref", value: code, httpOnly: true, sameSite: "lax", path: "/", maxAge: 60 * 60 * 24 * 30 });
    expect(waiting).toHaveLength(1);
    await Promise.all(waiting);
    expect((await svc().from("referral_visits").select("visits").eq("code", code).single()).data?.visits).toBe(1);
    expect((await peekLimit(buckets.referralVisitIp(visitor), AUTH_LIMITS.referralVisitPerIp)).used).toBe(1);

    // The router fetching ahead is not a visit, and a malformed code is not a referral.
    waiting.length = 0;
    const prefetch = await proxy(new NextRequest(`${origin}/?ref=${code}`, { headers: { "sec-fetch-dest": "empty", "x-forwarded-for": visitor } }), event);
    expect(prefetch.cookies.get("li_ref")?.value).toBe(code);
    const junk = await proxy(new NextRequest(`${origin}/?ref=${encodeURIComponent("<script>")}`, { headers: { accept: "text/html" } }), event);
    expect(junk.cookies.get("li_ref")).toBeUndefined();
    expect(waiting).toHaveLength(0);
  });

  it("leaves a fresh session alone and renews an expired one for both the page and the browser", async () => {
    const user = await createUser("proxy-session");
    const jar = new Map<string, string>();
    const signedIn = await cookieClient(jar).auth.verifyOtp({ token_hash: await magicToken(user.email), type: "magiclink" });
    expect(signedIn.error).toBeNull();
    const cookieHeader = () => [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
    expect(jar.size).toBeGreaterThan(0);
    expect([...jar.keys()].every(isSessionCookieName)).toBe(true);

    const fresh = await proxy(new NextRequest(`${origin}/today`, { headers: { cookie: cookieHeader() } }), event);
    expect(fresh.cookies.getAll()).toEqual([]);
    expect(forwardedPath(fresh)).toBe("/today");

    // Make the stored session look expired, exactly as it would an hour later.
    const stored = await combineChunks(SESSION_COOKIE_NAME, async (name) => jar.get(name));
    expect(stored?.startsWith("base64-")).toBe(true);
    const session = JSON.parse(stringFromBase64URL((stored ?? "").slice("base64-".length))) as { expires_at: number; refresh_token: string; access_token: string };
    const oldRefreshToken = session.refresh_token;
    session.expires_at = Math.floor(Date.now() / 1000) - 60;
    for (const name of [...jar.keys()]) jar.delete(name);
    for (const chunk of createChunks(SESSION_COOKIE_NAME, `base64-${stringToBase64URL(JSON.stringify(session))}`)) jar.set(chunk.name, chunk.value);

    const renewed = await proxy(new NextRequest(`${origin}/today?from=test`, { headers: { cookie: cookieHeader() } }), event);
    expect(renewed.status).toBe(200);
    expect(forwardedPath(renewed)).toBe("/today?from=test");
    const written = renewed.cookies.getAll().filter((cookie) => isSessionCookieName(cookie.name) && cookie.value !== "");
    expect(written.length).toBeGreaterThan(0);
    for (const cookie of written) expect(cookie).toMatchObject({ httpOnly: true, sameSite: "lax", path: "/" });

    const next = new Map(written.map((cookie) => [cookie.name, cookie.value]));
    const renewedRaw = await combineChunks(SESSION_COOKIE_NAME, async (name) => next.get(name));
    const renewedSession = JSON.parse(stringFromBase64URL((renewedRaw ?? "").slice("base64-".length))) as { expires_at: number; refresh_token: string; user: { id: string } };
    expect(renewedSession.user.id).toBe(user.id);
    expect(renewedSession.expires_at).toBeGreaterThan(Math.floor(Date.now() / 1000) + 60);
    expect(renewedSession.refresh_token).not.toBe(oldRefreshToken);
    // The page rendered for this very request already sees the renewed session.
    const forwardedCookies = renewed.headers.get("x-middleware-request-cookie") ?? "";
    for (const cookie of written) expect(forwardedCookies).toContain(`${cookie.name}=${cookie.value}`);
    // The response that carries a session must not be stored by a shared cache.
    expect(renewed.headers.get("cache-control") ?? "").toMatch(/no-store|private/);

    // Signing out removes the session cookies from the browser.
    const renewedJar = new Map(next);
    expect(await signOut(deps(cookieClient(renewedJar)))).toEqual({ ok: true });
    expect([...renewedJar.keys()].filter(isSessionCookieName)).toEqual([]);
  });
});
