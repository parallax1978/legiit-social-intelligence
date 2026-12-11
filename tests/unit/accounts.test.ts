import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateApiKey, hashApiKey, isApiKeyFormat } from "@/lib/auth/api-keys";
import { ApiError, isApiError } from "@/lib/auth/errors";
import { fieldErrorsOf, newPasswordSchema, signInSchema, signUpSchema } from "@/lib/auth/flows";
import { PASSWORD_MIN_LENGTH, passwordProblem } from "@/lib/auth/form-state";
import { loginPath, safeNextPath } from "@/lib/auth/redirects";
import { UNSUBSCRIBE_URL_PLACEHOLDER, cleanLine, escapeHtml, renderEmail, safeUrl } from "@/lib/email/layout";
import {
  accountClosed,
  accountDeleted,
  accountWasClosed,
  alreadyRegistered,
  confirmEmail,
  noAccount,
  reopenAccount,
  contentAlert,
  digest,
  researchComplete,
  resetPassword,
  welcome,
  type EmailContent,
} from "@/lib/email/templates";
import { deliver, parseAddress } from "@/lib/email/transport";
import { signUnsubscribeToken, unsubscribeUrl, verifyUnsubscribeToken, type UnsubscribeCategory } from "@/lib/email/unsubscribe";
import { buckets, clientIp, hashForBucket, ipLimitKey, normalizeIp } from "@/lib/limits/rate";
import { allowanceMessage } from "@/lib/limits/usage";
import { normalizeReferralCode } from "@/lib/referrals/record";

// Read at call time by src/lib/env.ts. Nothing in this file touches the network or the database.
process.env.APP_SECRET = "unit-test-secret-not-used-anywhere-else";
process.env.NEXT_PUBLIC_SITE_URL = "https://intel.example.test";

const USER_ID = "3f2b8c1e-6a4d-4c7b-9e2f-1a2b3c4d5e6f";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("safeNextPath", () => {
  it("keeps paths on this site", () => {
    expect(safeNextPath("/today")).toBe("/today");
    expect(safeNextPath("/research?q=a%20b&depth=deep#answer")).toBe("/research?q=a%20b&depth=deep#answer");
    expect(safeNextPath("/s/abc-123")).toBe("/s/abc-123");
    expect(safeNextPath("/welcome", "/today")).toBe("/welcome");
  });

  it("falls back for anything that is not a string path", () => {
    for (const value of [undefined, null, 42, true, {}, [], "", "today", "research/1", "?next=/today", "#x"]) {
      expect(safeNextPath(value)).toBe("/today");
    }
    expect(safeNextPath(undefined, "/welcome")).toBe("/welcome");
  });

  it("refuses every way of pointing at another site", () => {
    const attempts = [
      "https://evil.com",
      "http://evil.com/today",
      "HTTPS://EVIL.COM",
      "https:evil.com",
      "//evil.com",
      "///evil.com",
      "////evil.com/today",
      "/\\evil.com",
      "/\\/evil.com",
      "\\\\evil.com",
      "\\/evil.com",
      "/today\\..\\..\\evil.com",
      "javascript:alert(1)",
      "JaVaScRiPt:alert(1)",
      "/javascript:alert(1)\\",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "mailto:someone@evil.com",
      " /today",
      "/today ",
      "/to day",
      "/\t/evil.com",
      "/\n/evil.com",
      "/\r\n/evil.com",
      "/\u0000/evil.com",
      "/..//evil.com",
      "/./..//evil.com",
      "/a/../..//evil.com",
      "@evil.com",
      "evil.com",
    ];
    for (const attempt of attempts) {
      expect(safeNextPath(attempt), JSON.stringify(attempt)).toBe("/today");
      expect(safeNextPath(attempt, "/welcome"), JSON.stringify(attempt)).toBe("/welcome");
    }
  });

  it("refuses the same tricks when they are percent-encoded, once or more", () => {
    const attempts = [
      "/%2Fevil.com",
      "/%2fevil.com",
      "/%5Cevil.com",
      "/%5cevil.com",
      "/%252Fevil.com",
      "/%25252Fevil.com",
      "/%255Cevil.com",
      "%2F%2Fevil.com",
      "/%09/evil.com",
      "/%0A/evil.com",
      "/%0D%0A/evil.com",
      "/%00/evil.com",
      "/%2e%2e//evil.com",
      "/%2E%2E%2F%2Fevil.com",
      "/today%5C..%5Cevil.com",
      "/%E0%A4%A",
      "/%",
      "/%zz",
    ];
    for (const attempt of attempts) {
      expect(safeNextPath(attempt), attempt).toBe("/today");
    }
  });

  it("never returns to the sign-in pages or to endpoints that act on a GET", () => {
    for (const path of ["/login", "/login?next=/today", "/LOGIN", "/signup", "/forgot-password", "/auth/confirm?token_hash=x&type=signup", "/api/v1/research", "/_next/static/x.js", "/email/unsubscribe?token=x"]) {
      expect(safeNextPath(path), path).toBe("/today");
    }
    // Only whole segments are blocked.
    expect(safeNextPath("/loginhelp")).toBe("/loginhelp");
    expect(safeNextPath("/authors")).toBe("/authors");
  });

  it("refuses very long values", () => {
    expect(safeNextPath(`/${"a".repeat(2048)}`)).toBe("/today");
    expect(safeNextPath(`/${"a".repeat(2000)}`)).toBe(`/${"a".repeat(2000)}`);
  });

  it("only ever returns a path that starts with exactly one slash", () => {
    const samples = ["/today", "//evil.com", "/\\evil.com", "/%2F%2Fevil.com", "https://evil.com", "/a//b", "/research?next=//evil.com"];
    for (const sample of samples) {
      const result = safeNextPath(sample);
      expect(result.startsWith("/")).toBe(true);
      expect(result.startsWith("//")).toBe(false);
      expect(result.includes("\\")).toBe(false);
      expect(new URL(result, "https://intel.example.test").origin).toBe("https://intel.example.test");
    }
  });
});

describe("loginPath", () => {
  it("remembers a safe destination and drops an unsafe one", () => {
    expect(loginPath()).toBe("/login");
    expect(loginPath({ next: "/today" })).toBe("/login");
    expect(loginPath({ next: "/research?x=1" })).toBe("/login?next=%2Fresearch%3Fx%3D1");
    expect(loginPath({ next: "//evil.com", notice: "link_expired" })).toBe("/login?notice=link_expired");
    expect(loginPath({ next: "https://evil.com" })).toBe("/login");
    expect(loginPath({ notice: "signed_out" })).toBe("/login?notice=signed_out");
  });
});

describe("API keys", () => {
  const FORMAT = /^li_[2-9A-HJ-NP-Za-km-np-z]{8}_[2-9A-HJ-NP-Za-km-np-z]{32}$/;

  it("generates keys of the documented shape, with only the hash to store", () => {
    const generated = generateApiKey();
    expect(generated.key).toMatch(FORMAT);
    expect(generated.key).toHaveLength(44);
    expect(generated.prefix).toBe(generated.key.slice(0, 11));
    expect(generated.prefix).toMatch(/^li_[2-9A-HJ-NP-Za-km-np-z]{8}$/);
    expect(generated.hash).toBe(createHash("sha256").update(generated.key, "utf8").digest("hex"));
    expect(generated.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(generated.hash).not.toContain(generated.key.slice(12));
    expect(isApiKeyFormat(generated.key)).toBe(true);
  });

  it("never uses look-alike characters and never repeats a key", () => {
    const keys = new Set<string>();
    for (let i = 0; i < 300; i += 1) {
      const { key } = generateApiKey();
      expect(key.slice(3)).not.toMatch(/[01IOlo]/);
      keys.add(key);
    }
    expect(keys.size).toBe(300);
  });

  it("hashes deterministically", () => {
    const { key } = generateApiKey();
    expect(hashApiKey(key)).toBe(hashApiKey(key));
    expect(hashApiKey(key)).not.toBe(hashApiKey(`${key} `));
    // SHA-256 of the empty string and of "abc" are published test vectors.
    expect(hashApiKey("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(hashApiKey("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("recognises only well-formed keys", () => {
    const { key } = generateApiKey();
    const refused: unknown[] = ["", "li_", "li_short_key", key.slice(0, -1), `${key}x`, ` ${key}`, `${key}\n`, key.replace("li_", "sk_"), key.replace(/.$/, "0"), key.toUpperCase(), 12, null, undefined, { key }];
    for (const value of refused) {
      expect(isApiKeyFormat(value)).toBe(false);
    }
  });

  it("describes failures for the API without leaking anything", () => {
    const limited = ApiError.rateLimited(12.2);
    expect(limited.status).toBe(429);
    expect(limited.retryAfterSeconds).toBe(13);
    expect(limited.toBody()).toEqual({ error: { code: "rate_limited", message: limited.message } });
    expect(ApiError.unauthorized().status).toBe(401);
    expect(ApiError.forbidden().status).toBe(403);
    expect(isApiError(limited)).toBe(true);
    expect(isApiError(new Error("x"))).toBe(false);
  });
});

describe("unsubscribe tokens", () => {
  it("round-trips a claim", () => {
    const token = signUnsubscribeToken(USER_ID.toUpperCase(), "digest", 1_700_000_000);
    expect(token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(verifyUnsubscribeToken(token)).toEqual({ userId: USER_ID, category: "digest", issuedAt: 1_700_000_000 });
  });

  it("does not expire", () => {
    expect(verifyUnsubscribeToken(signUnsubscribeToken(USER_ID, "all", 1))).toEqual({ userId: USER_ID, category: "all", issuedAt: 1 });
  });

  it("refuses a token whose content was changed", () => {
    const token = signUnsubscribeToken(USER_ID, "digest", 1_700_000_000);
    const [payload = "", signature = ""] = token.split(".");

    const otherUser = Buffer.from(`4f2b8c1e-6a4d-4c7b-9e2f-1a2b3c4d5e6f.digest.1700000000`, "utf8").toString("base64url");
    const otherCategory = Buffer.from(`${USER_ID}.all.1700000000`, "utf8").toString("base64url");
    const otherTime = Buffer.from(`${USER_ID}.digest.1700000001`, "utf8").toString("base64url");
    expect(verifyUnsubscribeToken(`${otherUser}.${signature}`)).toBeNull();
    expect(verifyUnsubscribeToken(`${otherCategory}.${signature}`)).toBeNull();
    expect(verifyUnsubscribeToken(`${otherTime}.${signature}`)).toBeNull();

    // Every single-character change of the signature is refused.
    for (let i = 0; i < signature.length; i += 1) {
      const swapped = signature[i] === "A" ? "B" : "A";
      expect(verifyUnsubscribeToken(`${payload}.${signature.slice(0, i)}${swapped}${signature.slice(i + 1)}`)).toBeNull();
    }
    expect(verifyUnsubscribeToken(`${payload}.${signature.slice(0, -2)}`)).toBeNull();
    expect(verifyUnsubscribeToken(`${payload}.`)).toBeNull();
    expect(verifyUnsubscribeToken(token)).not.toBeNull();
  });

  it("refuses a token signed with another secret", () => {
    const token = signUnsubscribeToken(USER_ID, "content_alerts");
    vi.stubEnv("APP_SECRET", "a-different-secret");
    expect(verifyUnsubscribeToken(token)).toBeNull();
    const foreign = signUnsubscribeToken(USER_ID, "content_alerts");
    vi.unstubAllEnvs();
    expect(verifyUnsubscribeToken(foreign)).toBeNull();
    expect(verifyUnsubscribeToken(token)).not.toBeNull();
  });

  it("refuses malformed tokens and properly signed nonsense", () => {
    const refused: unknown[] = ["", "abc", "a.b", "a.b.c", ".", "..", null, undefined, 42, {}, "x".repeat(500), `${signUnsubscribeToken(USER_ID, "digest")}=`, `${signUnsubscribeToken(USER_ID, "digest")} `];
    for (const value of refused) {
      expect(verifyUnsubscribeToken(value)).toBeNull();
    }
    expect(verifyUnsubscribeToken(signUnsubscribeToken(USER_ID, "everything" as unknown as UnsubscribeCategory))).toBeNull();
    expect(verifyUnsubscribeToken(signUnsubscribeToken("not-a-user-id", "digest"))).toBeNull();
  });

  it("builds the link from the site address", () => {
    const url = unsubscribeUrl(USER_ID, "research_complete");
    expect(url.startsWith("https://intel.example.test/email/unsubscribe?token=")).toBe(true);
    expect(verifyUnsubscribeToken(new URL(url).searchParams.get("token"))).toMatchObject({ userId: USER_ID, category: "research_complete" });
  });
});

describe("escapeHtml and friends", () => {
  it("escapes the five special characters", () => {
    expect(escapeHtml(`<script>alert("x")</script> & 'y'`)).toBe("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;y&#39;");
    expect(escapeHtml("&amp;")).toBe("&amp;amp;");
    expect(escapeHtml(null)).toBe("");
    expect(escapeHtml(undefined)).toBe("");
    expect(escapeHtml(12)).toBe("12");
  });

  it("drops control characters", () => {
    expect(escapeHtml("a\u0000b\u0007c\u001Fd\u007Fe")).toBe("abcde");
  });

  it("keeps one line on one line", () => {
    expect(cleanLine("  Hello\r\nBcc: someone@example.com \t again ")).toBe("Hello Bcc: someone@example.com again");
    expect(cleanLine("x".repeat(400), 100)).toHaveLength(100);
  });

  it("only lets absolute web addresses become links", () => {
    expect(safeUrl("https://intel.example.test/today")).toBe("https://intel.example.test/today");
    for (const value of ["javascript:alert(1)", "data:text/html,x", "/today", "//evil.com", "", "vbscript:x", null, 42]) {
      expect(safeUrl(value)).toBeNull();
    }
    expect(safeUrl(UNSUBSCRIBE_URL_PLACEHOLDER)).toBe(UNSUBSCRIBE_URL_PLACEHOLDER);
  });
});

describe("email templates", () => {
  const HOSTILE = `<script>alert("x")</script><img src=x onerror=alert(1)>"'&`;
  const SITE = "https://intel.example.test";
  const link = (path: string) => `${SITE}${path}`;

  const essential: Record<string, EmailContent> = {
    confirmEmail: confirmEmail({ url: link("/auth/confirm?token_hash=abc&type=signup&next=%2Fwelcome") }),
    alreadyRegistered: alreadyRegistered({ loginUrl: link("/login"), forgotUrl: link("/forgot-password") }),
    noAccount: noAccount({ signupUrl: link("/signup") }),
    reopenAccount: reopenAccount({ url: link("/auth/confirm?token_hash=jkl&type=recovery&intent=reopen") }),
    accountWasClosed: accountWasClosed({ signupUrl: link("/signup") }),
    resetPassword: resetPassword({ url: link("/auth/confirm?token_hash=ghi&type=recovery&next=%2Freset-password") }),
    welcome: welcome({ name: HOSTILE, todayUrl: link("/today"), researchUrl: link("/research") }),
    accountDeleted: accountDeleted(),
    accountClosed: accountClosed(),
  };
  const optional: Record<string, EmailContent> = {
    researchComplete: researchComplete({ title: HOSTILE, headline: HOSTILE, summaryLines: [HOSTILE, "Second point"], url: link("/research/1") }),
    digest: digest({
      period: "weekly",
      headline: HOSTILE,
      know: [{ line: HOSTILE, url: link("/today#1") }],
      create: [{ title: HOSTILE, idea: HOSTILE }],
      url: link("/today"),
    }),
    contentAlert: contentAlert({ title: HOSTILE, line: HOSTILE, url: link("/today") }),
  };
  const all = { ...essential, ...optional };

  it("returns a subject, a preview line, HTML and a text alternative for every email", () => {
    for (const [name, mail] of Object.entries(all)) {
      expect(mail.subject.length, name).toBeGreaterThan(0);
      expect(mail.subject, name).not.toMatch(/[\r\n]/);
      expect(mail.preheader.length, name).toBeGreaterThan(0);
      expect(mail.html, name).toContain("<!DOCTYPE html>");
      expect(mail.text.trim().length, name).toBeGreaterThan(40);
      expect(mail.text, name).not.toMatch(/<\/?(table|td|a|p|div|span|br)\b/i);
      expect(mail.text, name).toContain("Legiit Intelligence");
    }
  });

  it("never lets a value break out of the markup", () => {
    for (const [name, mail] of Object.entries(all)) {
      expect(mail.html, name).not.toMatch(/<script/i);
      expect(mail.html, name).not.toMatch(/<img/i);
      expect(mail.html, name).not.toMatch(/onerror\s*=\s*alert\(1\)>/i);
      // Every "<" in the HTML belongs to a tag the layout wrote itself.
      const tags = mail.html.match(/<\/?([a-zA-Z!][a-zA-Z0-9]*)/g) ?? [];
      const allowed = new Set(["<!DOCTYPE", "<html", "</html", "<head", "</head", "<meta", "<title", "</title", "<body", "</body", "<div", "</div", "<table", "</table", "<tr", "</tr", "<td", "</td", "<a", "</a", "<br", "<span", "</span"]);
      for (const tag of tags) expect(allowed.has(tag), `${name}: ${tag}`).toBe(true);
      expect((mail.html.match(/</g) ?? []).length, name).toBe(tags.length);
    }
    expect(optional.contentAlert?.html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
    expect(essential.welcome?.html).toContain("&lt;script&gt;");
  });

  it("keeps hostile text out of the subject line", () => {
    const mail = researchComplete({ title: "Hooks\r\nBcc: someone@example.com", headline: "h", summaryLines: [], url: link("/research/1") });
    expect(mail.subject).toBe("Your research is ready: Hooks Bcc: someone@example.com");
  });

  it("drops links that are not web addresses", () => {
    const mail = contentAlert({ title: "t", line: "l", url: "javascript:alert(1)" });
    expect(mail.html).not.toContain("javascript:");
    expect(mail.text).not.toContain("javascript:");
    const reset = resetPassword({ url: "data:text/html,<b>x</b>" });
    expect(reset.html).not.toContain("data:text");
  });

  it("puts the link in both versions", () => {
    const url = link("/auth/confirm?token_hash=abc&type=signup&next=%2Fwelcome");
    expect(essential.confirmEmail?.text).toContain(url);
    expect(essential.confirmEmail?.html).toContain(escapeHtml(url));
    // Every new account chooses its password after confirming (finding 1).
    expect(essential.confirmEmail?.text).toContain("choose your password");
    expect(essential.alreadyRegistered?.text).toContain(link("/login"));
    expect(essential.alreadyRegistered?.text).toContain(link("/forgot-password"));
    // "You already have an account" carries no token: asking for it again can never invalidate a link (finding 3).
    expect(essential.alreadyRegistered?.text).not.toContain("token_hash");
    expect(essential.noAccount?.text).toContain(link("/signup"));
    expect(essential.noAccount?.text).not.toContain("token_hash");
    expect(essential.reopenAccount?.text).toContain("intent=reopen");
  });

  it("follows the brand rules: text wordmark, one purple button, 560px, no images", () => {
    for (const [name, mail] of Object.entries(all)) {
      expect(mail.html, name).toContain("max-width:560px");
      expect(mail.html, name).toContain("#8A12DC");
      expect(mail.html, name).toContain(">Legiit Intelligence</td>");
      expect(mail.html, name).not.toMatch(/gradient/i);
      expect(mail.html, name).not.toMatch(/\.png|\.jpg|\.gif|\.svg/i);
      expect((mail.html.match(/border-width:13px 24px/g) ?? []).length, name).toBeLessThanOrEqual(1);
      expect(`${mail.subject} ${mail.text}`, name).not.toMatch(/real-time|realtime|verified|!!/i);
    }
  });

  it("gives optional email an unsubscribe placeholder and essential email none", () => {
    for (const [name, mail] of Object.entries(optional)) {
      expect(mail.html, name).toContain(UNSUBSCRIBE_URL_PLACEHOLDER);
      expect(mail.text, name).toContain(UNSUBSCRIBE_URL_PLACEHOLDER);
    }
    for (const [name, mail] of Object.entries(essential)) {
      expect(mail.html, name).not.toContain(UNSUBSCRIBE_URL_PLACEHOLDER);
      expect(mail.text, name).not.toContain(UNSUBSCRIBE_URL_PLACEHOLDER);
    }
  });

  it("renders every kind of block in both versions", () => {
    const { html, text } = renderEmail({
      title: "T",
      preheader: "P <b>",
      blocks: [
        { type: "heading", text: "H <i>" },
        { type: "label", text: "label" },
        { type: "list", items: [{ title: "One", text: "first", url: link("/a") }, { text: "second" }] },
        { type: "divider" },
        { type: "link", label: "More", url: link("/b") },
      ],
      footer: { reason: "Because <reasons>", unsubscribe: true },
    });
    expect(html).toContain("H &lt;i&gt;");
    expect(html).toContain("P &lt;b&gt;");
    expect(html).toContain("Because &lt;reasons&gt;");
    expect(text).toContain("LABEL");
    expect(text).toContain("- One: first");
    expect(text).toContain(link("/a"));
    expect(text).toContain(`More:\n${link("/b")}`);
  });
});

describe("email transport", () => {
  const message = { to: "someone@example.test", subject: "Hello", html: "<p>Hello</p>", text: "Hello" };

  it("splits a sender into name and address", () => {
    expect(parseAddress("Legiit Intelligence <hello@example.test>")).toEqual({ name: "Legiit Intelligence", email: "hello@example.test" });
    expect(parseAddress("hello@example.test")).toEqual({ name: "", email: "hello@example.test" });
  });

  it("skips sending when nothing is configured", async () => {
    vi.stubEnv("EMAIL_TRANSPORT", "");
    vi.stubEnv("RESEND_API_KEY", "");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const result = await deliver(message);
    expect(result.status).toBe("skipped");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("posts to Resend with the key in a header and an idempotency key, and never repeats the key", async () => {
    vi.stubEnv("EMAIL_TRANSPORT", "");
    vi.stubEnv("RESEND_API_KEY", "re_unit_test_key");
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ id: "msg_1" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const sent = await deliver({ ...message, dedupeKey: "digest:2026-01-01", headers: { "List-Unsubscribe": "<https://intel.example.test/u>" } });
    expect(sent).toEqual({ status: "sent", transport: "resend", messageId: "msg_1" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(String(url)).toBe("https://api.resend.com/emails");
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe("Bearer re_unit_test_key");
    expect(headers.get("idempotency-key")).toBe("digest:2026-01-01");
    const body = JSON.parse(String(init?.body)) as { to: string[]; text: string; headers: Record<string, string> };
    expect(body.to).toEqual(["someone@example.test"]);
    expect(body.text).toBe("Hello");
    expect(body.headers["List-Unsubscribe"]).toBe("<https://intel.example.test/u>");
    expect(String(init?.body)).not.toContain("re_unit_test_key");

    fetchMock.mockImplementationOnce(async () => new Response(JSON.stringify({ message: "The API key is invalid" }), { status: 401 }));
    const failed = await deliver(message);
    expect(failed.status).toBe("failed");
    expect(JSON.stringify(failed)).not.toContain("re_unit_test_key");

    fetchMock.mockImplementationOnce(async () => {
      throw new Error("connect ECONNREFUSED");
    });
    const down = await deliver(message);
    expect(down.status).toBe("failed");
  });

  it("posts to Mailpit when the local transport is selected", async () => {
    vi.stubEnv("EMAIL_TRANSPORT", "mailpit");
    vi.stubEnv("MAILPIT_URL", "http://mailpit.example.test:8025");
    vi.stubEnv("EMAIL_FROM", "Legiit Intelligence <hello@example.test>");
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ ID: "abc" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const sent = await deliver(message);
    expect(sent).toEqual({ status: "sent", transport: "mailpit", messageId: "abc" });
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(String(url)).toBe("http://mailpit.example.test:8025/api/v1/send");
    const body = JSON.parse(String(init?.body)) as { From: { Email: string; Name: string }; To: { Email: string }[]; HTML: string; Text: string };
    expect(body.From).toEqual({ Email: "hello@example.test", Name: "Legiit Intelligence" });
    expect(body.To).toEqual([{ Email: "someone@example.test" }]);
    expect(body.Text).toBe("Hello");
  });
});

describe("password rule", () => {
  it("requires length", () => {
    expect(PASSWORD_MIN_LENGTH).toBe(10);
    expect(passwordProblem("Sh0rt!pw")).toMatch(/at least 10/);
    expect(passwordProblem("")).toMatch(/at least 10/);
  });

  it("requires some variety unless the password is long", () => {
    expect(passwordProblem("kzmvqwtrpyhd")).toMatch(/number or a symbol/);
    expect(passwordProblem("kzmvqwtrpyhdkzmv")).toBeNull();
    expect(passwordProblem("aaaaaaaaaaaaaaaa")).toMatch(/different characters/);
    expect(passwordProblem("1212121212121212")).toMatch(/different characters/);
  });

  it("refuses the obvious ones", () => {
    expect(passwordProblem("password-2026-xx")).toMatch(/easy to guess/);
    expect(passwordProblem("MyQwerty!2026")).toMatch(/easy to guess/);
    expect(passwordProblem("x12345678y!")).toMatch(/easy to guess/);
  });

  it("refuses a password built from the email address", () => {
    expect(passwordProblem("janedoe-2026-xy", "JaneDoe@example.com")).toMatch(/email address/);
    expect(passwordProblem("JANEDOE-2026-xy", "janedoe@example.com")).toMatch(/email address/);
    expect(passwordProblem("abc-2026-kzmv!", "abc@example.com")).toBeNull();
  });

  it("refuses more than the account system can store", () => {
    expect(passwordProblem(`${"abcdefghij".repeat(7)}123`)).toMatch(/too long/);
    expect(passwordProblem(`A1!${"é".repeat(35)}`)).toMatch(/too long/);
  });

  it("accepts good passwords", () => {
    for (const password of ["Tr1cky-Enough", "correct horse battery", "kT7#mQ2$vL9x", "long passphrase without digits"]) {
      expect(passwordProblem(password, "someone@example.com"), password).toBeNull();
    }
  });
});

describe("form validation", () => {
  it("normalises the email address and the optional first name", () => {
    const parsed = signUpSchema.safeParse({ email: "  Jane.Doe@Example.COM ", firstName: "  Jane " });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data).toEqual({ email: "jane.doe@example.com", firstName: "Jane" });
    const noName = signUpSchema.safeParse({ email: "jane@example.com", firstName: "" });
    expect(noName.success && noName.data.firstName).toBeNull();
  });

  it("reports the first problem of each field", () => {
    const parsed = signUpSchema.safeParse({ email: "not-an-email", firstName: "<b>Jane</b>" });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      const errors = fieldErrorsOf(parsed.error);
      expect(errors.email).toBe("Enter a valid email address.");
      expect(errors.firstName).toMatch(/letters/);
    }
    const missing = signUpSchema.safeParse({});
    expect(missing.success).toBe(false);
    if (!missing.success) expect(Object.keys(fieldErrorsOf(missing.error)).sort()).toEqual(["email"]);
  });

  it("never takes a password at sign-up (finding 1)", () => {
    const parsed = signUpSchema.safeParse({ email: "jane@example.com", password: "Tr1cky-Enough" });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data).not.toHaveProperty("password");
    expect(Object.keys(signUpSchema.shape).sort()).toEqual(["email", "firstName"]);
  });

  it("applies the email rule of the password where a password is chosen", () => {
    expect(passwordProblem("janedoe-2026-xy", "janedoe@example.com")).toMatch(/email address/);
  });

  it("does not apply the new-password rule when signing in", () => {
    expect(signInSchema.safeParse({ email: "jane@example.com", password: "x" }).success).toBe(true);
    expect(signInSchema.safeParse({ email: "jane@example.com", password: "" }).success).toBe(false);
    expect(newPasswordSchema.safeParse({ password: "short" }).success).toBe(false);
    expect(newPasswordSchema.safeParse({ password: "Tr1cky-Enough" }).success).toBe(true);
  });
});

describe("rate-limit buckets", () => {
  it("hashes email addresses, ignoring case and surrounding spaces", () => {
    const bucket = buckets.signInEmail("Jane.Doe@Example.com");
    expect(bucket).toMatch(/^signin:email:[0-9a-f]{32}$/);
    expect(bucket).toBe(buckets.signInEmail("  jane.doe@example.com "));
    expect(bucket).not.toBe(buckets.signInEmail("jane.doe@example.org"));
    expect(bucket.toLowerCase()).not.toContain("jane");
    expect(bucket.toLowerCase()).not.toContain("example");
    // The same address under another purpose is another bucket.
    expect(buckets.forgotEmail("jane.doe@example.com").split(":")[2]).toBe(bucket.split(":")[2]);
    expect(buckets.forgotEmail("jane.doe@example.com")).not.toBe(bucket);
  });

  it("hashes visitor addresses", () => {
    const bucket = buckets.signUpIp("203.0.113.7");
    expect(bucket).toMatch(/^signup:ip:[0-9a-f]{32}$/);
    expect(bucket).not.toContain("203");
    expect(bucket).not.toBe(buckets.signUpIp("203.0.113.8"));
    expect(buckets.signUpIp("unknown")).toBe(buckets.signUpIp("not an address"));
  });

  it("counts a whole IPv6 network as one visitor", () => {
    expect(ipLimitKey("2001:db8:1:2:3:4:5:6")).toBe("2001:db8:1:2::/64");
    expect(ipLimitKey("2001:db8:1:2::1")).toBe("2001:db8:1:2::/64");
    expect(ipLimitKey("2001:0db8:0001:0002:ffff:ffff:ffff:ffff")).toBe("2001:db8:1:2::/64");
    expect(ipLimitKey("::1")).toBe("0:0:0:0::/64");
    expect(ipLimitKey("203.0.113.7")).toBe("203.0.113.7");
    expect(ipLimitKey("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(ipLimitKey("garbage")).toBe("unknown");
    expect(buckets.signInIp("2001:db8:1:2:3:4:5:6")).toBe(buckets.signInIp("2001:db8:1:2::99"));
    expect(buckets.signInIp("2001:db8:1:2:3:4:5:6")).not.toBe(buckets.signInIp("2001:db8:1:3:3:4:5:6"));
  });

  it("depends on the application secret, so buckets cannot be computed elsewhere", () => {
    const before = hashForBucket("email|jane@example.com");
    expect(before).toMatch(/^[0-9a-f]{32}$/);
    expect(before).not.toBe(createHash("sha256").update("email|jane@example.com").digest("hex").slice(0, 32));
    vi.stubEnv("APP_SECRET", "another-secret");
    expect(hashForBucket("email|jane@example.com")).not.toBe(before);
  });

  it("keeps account and key ids readable", () => {
    expect(buckets.apiKey("key-id")).toBe("api:key:key-id");
    expect(buckets.usage("research", USER_ID)).toBe(`usage:research:user:${USER_ID}`);
  });

  it("reads the visitor address from the platform's headers on Vercel and validates it (finding 13)", () => {
    vi.stubEnv("VERCEL", "1");
    const from = (headers: Record<string, string>) => clientIp(new Headers(headers));
    expect(from({ "x-forwarded-for": "203.0.113.7, 10.0.0.1, 10.0.0.2" })).toBe("203.0.113.7");
    expect(from({ "x-forwarded-for": " 203.0.113.7:51234 " })).toBe("203.0.113.7");
    expect(from({ "x-forwarded-for": "[2001:DB8::1]:443" })).toBe("2001:db8::1");
    expect(from({ "x-forwarded-for": "<script>alert(1)</script>", "x-real-ip": "198.51.100.4" })).toBe("198.51.100.4");
    expect(from({ "x-forwarded-for": "999.1.1.1" })).toBe("unknown");
    expect(from({ "x-forwarded-for": "' OR 1=1 --" })).toBe("unknown");
    expect(from({})).toBe("unknown");
    expect(normalizeIp("::ffff:198.51.100.4")).toBe("198.51.100.4");
    expect(normalizeIp("fe80::1%eth0")).toBe("fe80::1");
    expect(normalizeIp("x".repeat(200))).toBeNull();
  });
});

describe("referral codes", () => {
  it("accepts eight characters of the referral alphabet, in any case", () => {
    expect(normalizeReferralCode("ABCD2345")).toBe("ABCD2345");
    expect(normalizeReferralCode(" abcd2345 ")).toBe("ABCD2345");
    for (const value of ["ABCD234", "ABCD23456", "ABCD234O", "ABCD2340", "ABCD234I", "ABCD234L", "ABCD-345", "", null, undefined, 12345678]) {
      expect(normalizeReferralCode(value)).toBeNull();
    }
  });
});

describe("allowance messages", () => {
  it("says what was used and when it resets, in plain words", () => {
    expect(allowanceMessage("research", 8)).toBe("You have used today's 8 research runs. They reset at midnight UTC.");
    expect(allowanceMessage("deepResearch", 1)).toBe("You have used today's 1 deep research run. It resets at midnight UTC.");
    expect(allowanceMessage("drafts", 0)).toBe("Drafts are not available right now. Please check back later.");
  });
});
