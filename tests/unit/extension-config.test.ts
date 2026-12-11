import { describe, expect, it } from "vitest";
import { generateApiKey, isApiKeyFormat } from "@/lib/auth/api-keys";
import {
  DEFAULT_BASE_URL,
  activeKey,
  appPages,
  cleanPastedKey,
  isKeyFormat,
  keyLabel,
  needsExtraPermission,
  normalizeBaseUrl,
  originPattern,
  readSettings,
} from "../../extension/lib/config.js";

const KEY = `li_AbCd2345_${"abcdefghijkmnpqrstuvwxyz23456789"}`;

describe("site address", () => {
  it.each([
    ["https://legiit-intelligence.vercel.app", DEFAULT_BASE_URL],
    ["https://legiit-intelligence.vercel.app/", DEFAULT_BASE_URL],
    ["legiit-intelligence.vercel.app", DEFAULT_BASE_URL],
    ["  https://Legiit-Intelligence.Vercel.App/settings?tab=keys#x ", DEFAULT_BASE_URL],
    ["https://intelligence.legiit.com", "https://intelligence.legiit.com"],
    ["https://preview-123.vercel.app:8443", "https://preview-123.vercel.app:8443"],
    ["http://localhost:3000", "http://localhost:3000"],
    ["localhost:3000", "http://localhost:3000"],
    ["127.0.0.1:3000/today", "http://127.0.0.1:3000"],
    ["https://localhost:3443", "https://localhost:3443"],
  ])("accepts %s as %s", (input, expected) => {
    expect(normalizeBaseUrl(input)).toEqual({ ok: true, baseUrl: expected });
  });

  it.each([
    "",
    "   ",
    "http://legiit-intelligence.vercel.app",
    "http://192.168.1.10:3000",
    "ftp://legiit-intelligence.vercel.app",
    "javascript:alert(1)",
    "https://user:secret@legiit-intelligence.vercel.app",
    "https://intranet",
    "https://10.0.0.1",
    "https://[::1]:3000",
    "https://exa mple.com",
    `https://${"a".repeat(300)}.com`,
  ])("refuses %s with a message", (input) => {
    const result = normalizeBaseUrl(input);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message.length).toBeGreaterThan(10);
  });

  it("refuses values that are not text", () => {
    expect(normalizeBaseUrl(undefined).ok).toBe(false);
    expect(normalizeBaseUrl(42).ok).toBe(false);
  });

  it("asks for extra access only for addresses other than the production site", () => {
    expect(needsExtraPermission(DEFAULT_BASE_URL)).toBe(false);
    expect(needsExtraPermission("http://localhost:3000")).toBe(true);
    expect(originPattern("http://localhost:3000")).toBe("http://localhost:3000/*");
    expect(originPattern(DEFAULT_BASE_URL)).toBe(`${DEFAULT_BASE_URL}/*`);
  });
});

describe("extension key", () => {
  it("has the same format as the keys the app issues", () => {
    for (let i = 0; i < 20; i++) {
      const { key } = generateApiKey();
      expect(isKeyFormat(key)).toBe(true);
      expect(isApiKeyFormat(key)).toBe(true);
    }
    for (const bad of ["", "li_short", `${KEY}x`, KEY.replace("li_", "lk_"), KEY.replace("A", "0"), KEY.replace("a", "l"), 42, null]) {
      expect(isKeyFormat(bad)).toBe(false);
      expect(isApiKeyFormat(bad)).toBe(false);
    }
  });

  it("tidies a pasted key", () => {
    expect(cleanPastedKey(`  ${KEY}\n`)).toBe(KEY);
    expect(cleanPastedKey(`Bearer ${KEY}`)).toBe(KEY);
    expect(cleanPastedKey(`"${KEY}"`)).toBe(KEY);
    expect(cleanPastedKey(undefined)).toBe("");
  });

  it("shows only the public start of a key", () => {
    expect(keyLabel(KEY)).toBe("li_AbCd2345");
    expect(keyLabel("not a key")).toBe("");
  });
});

describe("stored settings", () => {
  it("fall back to safe defaults", () => {
    expect(readSettings({})).toEqual({ baseUrl: DEFAULT_BASE_URL, apiKey: null, keyBaseUrl: null, openResults: true, account: null });
    expect(readSettings({ baseUrl: "http://evil.example", apiKey: "nope", openResults: "yes", account: "x" })).toEqual({
      baseUrl: DEFAULT_BASE_URL,
      apiKey: null,
      keyBaseUrl: null,
      openResults: true,
      account: null,
    });
    expect(readSettings({ account: { email: "a@example.test", name: 3 } }).account).toEqual({ email: "a@example.test", name: null });
  });

  it("send a key only to the site address it was saved for", () => {
    const saved = readSettings({ baseUrl: DEFAULT_BASE_URL, apiKey: KEY, keyBaseUrl: DEFAULT_BASE_URL });
    expect(activeKey(saved)).toBe(KEY);
    const moved = readSettings({ baseUrl: "http://localhost:3000", apiKey: KEY, keyBaseUrl: DEFAULT_BASE_URL });
    expect(activeKey(moved)).toBeNull();
    expect(activeKey(readSettings({ apiKey: KEY }))).toBeNull();
  });
});

describe("app pages", () => {
  it("build result addresses from checked ids only", () => {
    expect(appPages.saved(DEFAULT_BASE_URL)).toBe(`${DEFAULT_BASE_URL}/saved`);
    expect(appPages.research(DEFAULT_BASE_URL, "abc-123")).toBe(`${DEFAULT_BASE_URL}/research/abc-123`);
    expect(appPages.research(DEFAULT_BASE_URL, "../admin")).toBe(`${DEFAULT_BASE_URL}/research`);
    expect(appPages.creator(DEFAULT_BASE_URL, "NASA")).toBe(`${DEFAULT_BASE_URL}/creators/nasa`);
    expect(appPages.creator(DEFAULT_BASE_URL, "na/sa")).toBe(`${DEFAULT_BASE_URL}/creators`);
    expect(appPages.home(DEFAULT_BASE_URL)).toBe(`${DEFAULT_BASE_URL}/today`);
    expect(appPages.keys(DEFAULT_BASE_URL)).toBe(`${DEFAULT_BASE_URL}/settings/developer-keys`);
  });
});
