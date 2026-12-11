import { createHmac } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { AuthApiError } from "@supabase/supabase-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createdByThisProduct, mustChoosePassword } from "@/lib/auth/accounts";
import { isListedAdminEmail, operatorAccess } from "@/lib/auth/admin";
import { checkEmailPath, readCheckEmailKind, readPendingEmail } from "@/lib/auth/check-email";
import { isLegacyAccount, signUpSchema, updatePassword } from "@/lib/auth/flows";
import { EMAIL_LINK_TTL_SECONDS, emailLinkParams, signEmailLink, verifyEmailLink } from "@/lib/auth/links";
import { proxyApplies } from "@/lib/auth/proxy-helpers";
import { readLoginNotice, safeNextPath } from "@/lib/auth/redirects";
import { isAuthTroubleStatus, sessionWrites, watchAuthCalls } from "@/lib/auth/session-cookie";
import { emailPreferencesFormSchema } from "@/lib/email/preferences";
import { MissingConfigError, env } from "@/lib/env";
import { clientIp as clientIpFrom, UNKNOWN_IP } from "@/lib/limits/ip";
import { AUTH_LIMITS, accountBucketNames, buckets, clientIp } from "@/lib/limits/rate";
import type { Db } from "@/lib/supabase/service";
import { config as proxyConfig } from "@/proxy";

/**
 * Unit tests for the account-security fixes (docs/build/reports/accounts-security-review.md).
 * Each block names its finding; each test fails if that fix is reverted. No network, no database.
 */

process.env.APP_SECRET = "unit-test-secret-not-used-anywhere-else";
process.env.NEXT_PUBLIC_SITE_URL = "https://intel.example.test";

const NOW = new Date("2026-12-11T12:00:00Z");
const TOKEN = "pkce_0123456789abcdef0123456789abcdef0123456789abcdef";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function paramsOf(url: string): Record<string, string> {
  return Object.fromEntries(new URL(url).searchParams.entries());
}

function resign(params: Record<string, string>): Record<string, string> {
  const key = createHmac("sha256", "unit-test-secret-not-used-anywhere-else").update("li.email-link.v1").digest();
  const canonical = ["v1", params.token_hash, params.type, params.intent, params.next, params.exp].join("\n");
  return { ...params, sig: createHmac("sha256", key).update(canonical).digest("base64url") };
}

describe("signed email links (finding 4)", () => {
  const url = signEmailLink({ tokenHash: TOKEN, type: "signup", intent: "confirm" }, NOW);
  const params = paramsOf(url);

  it("points at the confirm page of the site and carries a signature and an expiry", () => {
    expect(url.startsWith("https://intel.example.test/auth/confirm?")).toBe(true);
    expect(params).toMatchObject({ token_hash: TOKEN, type: "signup", intent: "confirm", next: "/welcome" });
    expect(Number(params.exp)).toBe(Math.floor(NOW.getTime() / 1000) + EMAIL_LINK_TTL_SECONDS);
    expect(params.sig).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("accepts its own links until they expire", () => {
    const check = verifyEmailLink(params, NOW);
    expect(check).toEqual({ ok: true, link: { tokenHash: TOKEN, type: "signup", intent: "confirm", next: "/welcome", expiresAt: Number(params.exp) } });
    const later = new Date(NOW.getTime() + (EMAIL_LINK_TTL_SECONDS - 1) * 1000);
    expect(verifyEmailLink(params, later).ok).toBe(true);
    expect(verifyEmailLink(params, new Date(NOW.getTime() + EMAIL_LINK_TTL_SECONDS * 1000))).toEqual({ ok: false, reason: "expired" });
  });

  it("refuses a link when any signed part was changed", () => {
    for (const [name, value] of [
      ["token_hash", `${TOKEN}x`],
      ["type", "recovery"],
      ["intent", "reset"],
      ["next", "/settings"],
      ["exp", String(Number(params.exp) + 3600)],
    ] as const) {
      expect(verifyEmailLink({ ...params, [name]: value }, NOW), name).toEqual({ ok: false, reason: "invalid" });
    }
    const sig = params.sig ?? "";
    const flipped = `${sig.slice(0, -1)}${sig.endsWith("A") ? "B" : "A"}`;
    expect(verifyEmailLink({ ...params, sig: flipped }, NOW)).toEqual({ ok: false, reason: "invalid" });
    expect(verifyEmailLink({ ...params, sig: undefined }, NOW)).toEqual({ ok: false, reason: "invalid" });
  });

  it("refuses link types this application never issues, even when correctly signed", () => {
    for (const type of ["magiclink", "email", "invite", "email_change"]) {
      expect(verifyEmailLink(resign({ ...params, type }), NOW), type).toEqual({ ok: false, reason: "invalid" });
    }
    // A password link may only carry a recovery token.
    expect(verifyEmailLink(resign({ ...params, type: "signup", intent: "reset" }), NOW)).toEqual({ ok: false, reason: "invalid" });
    // A properly signed recovery link for a reset is accepted.
    expect(verifyEmailLink(resign({ ...params, type: "recovery", intent: "reset", next: "/today" }), NOW).ok).toBe(true);
  });

  it("refuses a signed link whose destination is not a safe path on this site", () => {
    expect(verifyEmailLink(resign({ ...params, next: "//evil.example" }), NOW)).toEqual({ ok: false, reason: "invalid" });
    expect(verifyEmailLink(resign({ ...params, next: "/auth/confirm" }), NOW)).toEqual({ ok: false, reason: "invalid" });
  });

  it("is keyed by APP_SECRET", () => {
    vi.stubEnv("APP_SECRET", "another-secret");
    expect(verifyEmailLink(params, NOW)).toEqual({ ok: false, reason: "invalid" });
  });

  it("keeps only the link's own parameters, as single strings", () => {
    const raw: Record<string, unknown> = { ...params, extra: "x", type: ["signup", "recovery"] };
    const picked = emailLinkParams((name) => raw[name]);
    expect(Object.keys(picked).sort()).toEqual(["exp", "intent", "next", "sig", "token_hash"]);
  });

  it("refuses to sign a link whose purpose and token type do not belong together", () => {
    expect(() => signEmailLink({ tokenHash: TOKEN, type: "signup", intent: "reset" }, NOW)).toThrow();
    expect(() => signEmailLink({ tokenHash: "short", type: "recovery", intent: "reset" }, NOW)).toThrow();
  });
});

describe("production configuration (findings 16 and 17)", () => {
  function deployed(): void {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VERCEL_ENV", "production");
  }

  it("never signs with a key derived from the service key in production", () => {
    deployed();
    vi.stubEnv("APP_SECRET", "");
    expect(() => env.appSecret()).toThrow(MissingConfigError);
    expect(() => signEmailLink({ tokenHash: TOKEN, type: "signup", intent: "confirm" }, NOW)).toThrow(MissingConfigError);
    expect(env.configProblems().map((p) => p.variable)).toContain("APP_SECRET");
    expect(env.status().app_secret).toBe(false);
  });

  it("never emails links to a plain-http site address in production", () => {
    deployed();
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "http://intel.example.test");
    expect(() => env.linkSiteUrl()).toThrow(MissingConfigError);
    expect(env.configProblems().map((p) => p.variable)).toEqual(["NEXT_PUBLIC_SITE_URL"]);
    expect(env.status().site_url_https).toBe(false);
    expect(env.secureCookies()).toBe(true);
  });

  it("reports nothing outside deployed production, and keeps working locally", () => {
    vi.stubEnv("APP_SECRET", "");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "local-service-key");
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "http://localhost:3000");
    expect(env.configProblems()).toEqual([]);
    expect(env.appSecret()).toBe("derived:local-service-key");
    expect(env.linkSiteUrl()).toBe("http://localhost:3000");
  });

  it("reports both problems at once and nothing when both are fixed", () => {
    deployed();
    vi.stubEnv("APP_SECRET", "");
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "");
    expect(env.configProblems().map((p) => p.variable).sort()).toEqual(["APP_SECRET", "NEXT_PUBLIC_SITE_URL"]);
    vi.stubEnv("APP_SECRET", "s3cret");
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://intel.legiit.com");
    expect(env.configProblems()).toEqual([]);
  });
});

describe("client addresses (finding 13)", () => {
  const spoofed = new Headers({ "x-forwarded-for": "203.0.113.7", "x-real-ip": "198.51.100.4", "x-vercel-forwarded-for": "192.0.2.1" });

  it("trusts no header unless the platform in front sets them", () => {
    expect(clientIpFrom(spoofed, false)).toBe(UNKNOWN_IP);
    vi.stubEnv("VERCEL", "");
    vi.stubEnv("VERCEL_ENV", "");
    expect(clientIp(spoofed)).toBe(UNKNOWN_IP);
  });

  it("on Vercel prefers x-vercel-forwarded-for, then x-real-ip, then the first x-forwarded-for entry", () => {
    expect(clientIpFrom(spoofed, true)).toBe("192.0.2.1");
    expect(clientIpFrom(new Headers({ "x-forwarded-for": "203.0.113.7, 10.0.0.1", "x-real-ip": "198.51.100.4" }), true)).toBe("198.51.100.4");
    expect(clientIpFrom(new Headers({ "x-forwarded-for": "203.0.113.7, 10.0.0.1" }), true)).toBe("203.0.113.7");
    vi.stubEnv("VERCEL", "1");
    expect(clientIp(spoofed)).toBe("192.0.2.1");
  });
});

describe("safe destinations after signing in (finding 7)", () => {
  it("refuses encoded and disguised forms of the account pages and other sites", () => {
    for (const value of [
      "/%61uth/confirm",
      "/AUTH/confirm",
      "/auth;/confirm",
      "/login.",
      "/reset-password.",
      "/Reset-Password/",
      "/check-email",
      "/%252F%252Fevil.example",
      "/%2F%2Fevil.example",
      "/%5C%5Cevil.example",
      "/%25252525252F%25252525252Fevil.example",
    ]) {
      expect(safeNextPath(value), value).toBe("/today");
    }
  });

  it("keeps ordinary paths and their query strings as they are", () => {
    expect(safeNextPath("/research/42?tab=posts&q=a%25b")).toBe("/research/42?tab=posts&q=a%25b");
    expect(safeNextPath("/today")).toBe("/today");
  });

  it("knows only its own sign-in notices", () => {
    expect(readLoginNotice("account_closed")).toBe("account_closed");
    expect(readLoginNotice("<script>")).toBeNull();
  });
});

describe("session cookies when the auth server is in trouble (finding 4)", () => {
  const removal = { name: "li-auth.0", value: "", options: {} };
  const write = { name: "li-auth.0", value: "base64-abc", options: {} };

  it("never applies cookie removals that follow a 429 or a 5xx", () => {
    expect(sessionWrites([removal], true)).toEqual([]);
    expect(sessionWrites([removal, { ...removal, name: "li-auth.1" }], true)).toEqual([]);
    expect(sessionWrites([removal], false)).toEqual([removal]);
    expect(sessionWrites([write, removal], true)).toEqual([write, removal]);
  });

  it("counts 429 and every 5xx as trouble, and nothing else", () => {
    expect([429, 500, 502, 503].every(isAuthTroubleStatus)).toBe(true);
    expect([200, 400, 401, 403, 404, 422].some(isAuthTroubleStatus)).toBe(false);
  });

  it("notices trouble in the calls it watches", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 429 })));
    const watch = watchAuthCalls(1000);
    expect(watch.troubled()).toBe(false);
    await watch.fetch("https://auth.example.test/user");
    expect(watch.troubled()).toBe(true);

    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 401 })));
    const calm = watchAuthCalls(1000);
    await calm.fetch("https://auth.example.test/user");
    expect(calm.troubled()).toBe(false);

    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("fetch failed"))));
    const down = watchAuthCalls(1000);
    await expect(down.fetch("https://auth.example.test/user")).rejects.toThrow();
    expect(down.troubled()).toBe(true);
  });
});

/** Next's own matcher compiler: the same code `next build` uses for `config.matcher` (no public types). */
type MatcherCompiler = { getMiddlewareMatchers: (matcher: unknown, nextConfig: object) => unknown };
type RouteMatcher = { getMiddlewareRouteMatcher: (matchers: unknown) => (pathname: string, request: { headers: Record<string, string> }, query: object) => boolean };
const nodeRequire = createRequire(import.meta.url);

describe("the auth server busy while a password is chosen (finding 4)", () => {
  it("says 'busy', never 'link expired', when the session cannot be checked for load", async () => {
    // The account is known, but checking how the session was opened needs the auth server's
    // signing keys, and it answers 429. No database and no network are reached on this path.
    const user = { id: "3f2b8c1e-6a4d-4c7b-9e2f-1a2b3c4d5e6f", email: "jane@example.com", app_metadata: {} };
    const session = {
      auth: {
        getUser: async () => ({ data: { user }, error: null }),
        getClaims: async () => ({ data: null, error: new AuthApiError("Request rate limit reached", 429, "over_request_rate_limit") }),
      },
    } as unknown as Db;
    const result = await updatePassword({ password: "Kq7!vTz9-unit-test" }, { ip: "203.0.113.7" }, { sessionClient: async () => session });
    expect(result).toMatchObject({ ok: false, code: "busy", message: "We're busy, please try again in a minute." });
  });
});

describe("the proxy's reach (finding 18)", () => {
  const { getMiddlewareMatchers } = nodeRequire("next/dist/build/analysis/get-page-static-info") as MatcherCompiler;
  const { getMiddlewareRouteMatcher } = nodeRequire("next/dist/shared/lib/router/utils/middleware-route-matcher") as RouteMatcher;
  const matches = getMiddlewareRouteMatcher(getMiddlewareMatchers(proxyConfig.matcher, {}));
  const paths = [
    "/",
    "/today",
    "/today/",
    "/auth/confirm",
    "/email/preferences",
    "/creators/john.doe",
    "/creators/john.doe/posts",
    "/brand/logo.svg",
    "/favicon.ico",
    "/robots.txt",
    "/.well-known/security.txt",
    "/x/.well-known/y",
    "/a.b/c.d/e",
    "/api/v1",
    "/api/v1/research",
    "/api/v10",
    "/api/cron/tick",
    "/api/cronjob",
    "/api/worker",
    "/api/mcp/sse",
    "/api/account",
    "/_next/static/chunk.js",
    "/_next",
    "/_nextish",
  ];

  it("runs on pages and skips static files, machine endpoints and API-key routes, exactly as its guard says", () => {
    for (const path of paths) {
      expect(matches(path, { headers: {} }, {}), path).toBe(proxyApplies(path));
    }
    expect(proxyApplies("/today")).toBe(true);
    expect(proxyApplies("/api/v1/research")).toBe(false);
    expect(proxyApplies("/api/v10")).toBe(true);
    expect(proxyApplies("/brand/logo.svg")).toBe(false);
  });
});

describe("operator access (finding 2)", () => {
  it("needs the role row, a listed address and a confirmed address, all at once", () => {
    vi.stubEnv("ADMIN_EMAILS", "Ops@Example.com, second@example.com");
    expect(isListedAdminEmail("ops@example.com")).toBe(true);
    expect(isListedAdminEmail(" OPS@example.COM ")).toBe(true);
    expect(isListedAdminEmail("ops@example.com.evil")).toBe(false);
    expect(operatorAccess({ hasRoleRow: true, email: "ops@example.com", emailVerified: true })).toBe(true);
    expect(operatorAccess({ hasRoleRow: false, email: "ops@example.com", emailVerified: true })).toBe(false);
    expect(operatorAccess({ hasRoleRow: true, email: "ops@example.com", emailVerified: false })).toBe(false);
    expect(operatorAccess({ hasRoleRow: true, email: "someone@example.com", emailVerified: true })).toBe(false);
    // Removing the address from the list takes effect at once, whatever the role table says.
    vi.stubEnv("ADMIN_EMAILS", "second@example.com");
    expect(operatorAccess({ hasRoleRow: true, email: "ops@example.com", emailVerified: true })).toBe(false);
  });
});

describe("account marks (findings 1, 5 and 6)", () => {
  it("reads the choose-a-password mark and where an account was created", () => {
    expect(mustChoosePassword({ li_choose_password: true })).toBe(true);
    expect(mustChoosePassword({ li_choose_password: "true" })).toBe(false);
    expect(mustChoosePassword({})).toBe(false);
    expect(mustChoosePassword(undefined)).toBe(false);
    expect(createdByThisProduct({ li_origin: "intel" })).toBe(true);
    expect(createdByThisProduct({ li_origin: "legiit" })).toBe(false);
    expect(createdByThisProduct(null)).toBe(false);
  });

  it("treats an account whose profile came long after it as shared with the previous application", () => {
    expect(isLegacyAccount("2026-12-11T12:00:00Z", "2025-01-01T00:00:00Z")).toBe(true);
    expect(isLegacyAccount("2026-12-11T12:00:05Z", "2026-12-11T12:00:00Z")).toBe(false);
  });

  it("has no password field anywhere in sign-up", () => {
    expect(Object.keys(signUpSchema.shape)).not.toContain("password");
  });
});

describe("rate-limit bookkeeping (findings 8, 9 and 10)", () => {
  const USER = "3f2b8c1e-6a4d-4c7b-9e2f-1a2b3c4d5e6f";

  it("names every bucket of an account exactly, so deletion never matches by pattern", () => {
    const names = accountBucketNames({ userId: USER, email: "Jane@Example.com", apiKeyIds: ["k1"], usageKinds: ["research"] });
    expect(names).toContain(buckets.signInEmail("jane@example.com"));
    expect(names).toContain(buckets.passwordCheck(USER));
    expect(names).toContain(buckets.apiAccount(USER));
    expect(names).toContain(buckets.apiKey("k1"));
    expect(names).toContain(buckets.usage("research", USER));
    expect(names.every((name) => !/[%*]/.test(name))).toBe(true);
    expect(names.join(" ")).not.toContain("jane");
  });

  it("limits API keys per account and bad keys per address, and has no limit on valid unsubscribes", () => {
    expect(buckets.apiAccount(USER)).toBe(`api:user:${USER}`);
    expect(buckets.apiBadKeyIp("203.0.113.7")).toMatch(/^api:badkey:ip:[0-9a-f]{32}$/);
    expect(AUTH_LIMITS.apiKeyCreatePerUser.limit).toBeGreaterThan(0);
    expect(Object.keys(AUTH_LIMITS)).not.toContain("unsubscribePerIp");
    expect(buckets.unsubscribeInvalidIp("203.0.113.7")).toMatch(/^unsub:bad:ip:/);
  });

  it("keeps app-wide caps on calls to the auth server, scoped for tests", () => {
    expect(buckets.signInAll()).toBe("signin:all");
    expect(buckets.signInAll("t1")).toBe("signin:all:t1");
    expect(buckets.verifyAll("t1")).toBe("verify:all:t1");
    vi.stubEnv("AUTH_PASSWORD_SIGNINS_PER_MINUTE", "3");
    expect(env.authBudget().passwordSignInsPerMinute).toBe(3);
  });
});

describe("emailed links are used on a button press, never on GET (finding 1)", () => {
  it("has a page at /auth/confirm and no request handler that could act on a GET", () => {
    expect(existsSync("src/app/auth/confirm/page.tsx")).toBe(true);
    expect(existsSync("src/app/auth/confirm/route.ts")).toBe(false);
    expect(existsSync("src/app/auth/confirm/actions.ts")).toBe(true);
  });
});

describe("the check-your-email step", () => {
  it("never puts the address in a URL, and reads only plain addresses from its cookie", () => {
    expect(checkEmailPath("signup")).toBe("/check-email?for=signup");
    expect(readCheckEmailKind(["reset"])).toBe("reset");
    expect(readCheckEmailKind("anything")).toBe("signup");
    expect(readPendingEmail(" Jane@Example.com ")).toBe("jane@example.com");
    expect(readPendingEmail("<script>@x")).toBe("");
    expect(readPendingEmail(undefined)).toBe("");
  });
});

describe("email preferences form", () => {
  it("reads ticked boxes and refuses unknown choices", () => {
    expect(emailPreferencesFormSchema.parse({ researchComplete: "on", digest: "weekly", contentAlerts: "", productUpdates: null, unsubscribedAll: undefined })).toEqual({
      researchComplete: true,
      digest: "weekly",
      contentAlerts: false,
      productUpdates: false,
      unsubscribedAll: false,
    });
    expect(emailPreferencesFormSchema.safeParse({ digest: "hourly" }).success).toBe(false);
    expect(emailPreferencesFormSchema.safeParse({ digest: "off", researchComplete: "yes please" }).success).toBe(false);
  });
});
