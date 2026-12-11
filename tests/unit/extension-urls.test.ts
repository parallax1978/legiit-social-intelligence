import { describe, expect, it } from "vitest";
import { RESERVED_HANDLES, parseHandle } from "@/lib/creators/handles";
import { parseSavedPostUrl } from "@/lib/saved/types";
import {
  POST_LINK_PATTERNS,
  RESERVED_PATHS,
  X_LINK_PATTERNS,
  canonicalPostUrl,
  describePage,
  isHandle,
  isPostId,
  isXPage,
  parseXUrl,
} from "../../extension/lib/x-urls.js";

const ID = "1790000000000000000";

/**
 * Chrome's match-pattern rules (developer.chrome.com/docs/extensions/develop/concepts/match-patterns):
 * scheme, host ("*", "*.domain" or exact, any port when none is given) and a path glob matched
 * against the path and query.
 */
function matchesPattern(pattern: string, address: string): boolean {
  const m = /^(\*|https?):\/\/(\*|\*\.[^/:]+|[^/:*]+)(?::(\*|\d+))?(\/.*)$/.exec(pattern);
  if (!m) throw new Error(`Not a match pattern: ${pattern}`);
  const [, scheme, host, port, path] = m;
  const url = new URL(address);
  const urlScheme = url.protocol.slice(0, -1);
  if (scheme === "*" ? urlScheme !== "http" && urlScheme !== "https" : urlScheme !== scheme) return false;
  const hostname = url.hostname.toLowerCase();
  if (host !== "*") {
    if (host.startsWith("*.")) {
      const base = host.slice(2).toLowerCase();
      if (hostname !== base && !hostname.endsWith(`.${base}`)) return false;
    } else if (hostname !== host.toLowerCase()) return false;
  }
  if (port !== undefined && port !== "*" && url.port !== port) return false;
  const glob = new RegExp(`^${path.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
  return glob.test(`${url.pathname}${url.search}`);
}

describe("parseXUrl: posts", () => {
  it.each([
    [`https://x.com/NASA/status/${ID}`, "NASA"],
    [`https://twitter.com/nasa/status/${ID}?s=20&t=AbCdEf`, "nasa"],
    [`https://mobile.twitter.com/nasa/status/${ID}/photo/1`, "nasa"],
    [`https://www.x.com/nasa/statuses/${ID}`, "nasa"],
    [`https://m.twitter.com/nasa/status/${ID}#reply`, "nasa"],
    [`x.com/nasa/status/${ID}`, "nasa"],
    [`  https://X.COM/nasa/status/${ID}/analytics  `, "nasa"],
    [`http://x.com/nasa/status/${ID}`, "nasa"],
    [`https://x.com/nasa/Status/${ID}`, "nasa"],
  ])("reads %s as a post by @%s", (input, handle) => {
    expect(parseXUrl(input)).toEqual({ kind: "post", id: ID, handle, url: `https://x.com/${handle}/status/${ID}` });
  });

  it.each([`https://x.com/i/web/status/${ID}`, `https://x.com/i/status/${ID}`, `https://twitter.com/i/web/status/${ID}?s=19`])(
    "reads %s as a post whose author the link does not name",
    (input) => {
      expect(parseXUrl(input)).toEqual({ kind: "post", id: ID, handle: null, url: `https://x.com/i/status/${ID}` });
    },
  );

  it("drops query strings and fragments, so share-tracking parameters are never sent", () => {
    const parsed = parseXUrl(`https://x.com/nasa/status/${ID}?t=secret-share-token&s=20#top`);
    expect(parsed?.url).toBe(`https://x.com/nasa/status/${ID}`);
    expect(parsed?.url).not.toContain("secret");
  });

  it.each([
    "https://x.com/nasa/status/123456", // below the first post id X ever issued
    "https://x.com/nasa/status/29700859246",
    "https://x.com/nasa/status/12345678901234567890123456", // too long
    "https://x.com/nasa/status/abc",
    "https://x.com/nasa/status/",
    "https://x.com/nasa/status",
    `https://x.com:8443/nasa/status/${ID}`,
    `https://user:pass@x.com/nasa/status/${ID}`,
    `https://notx.com/nasa/status/${ID}`,
    `https://x.com.evil.example/nasa/status/${ID}`,
    `https://evil.example/?next=https://x.com/nasa/status/${ID}`,
    `https://api.x.com/nasa/status/${ID}`,
    `ftp://x.com/nasa/status/${ID}`,
    "javascript:alert(1)",
    `https://x.com/explore/status/${ID}`,
    `https://x.com/sixteen_chars_xx/status/${ID}`,
    `https://x.com/na-sa/status/${ID}`,
    `https://x.com/i/bookmarks/status/${ID}`,
    "",
    "not a url",
  ])("refuses %s", (input) => {
    expect(parseXUrl(input)?.kind === "post").toBe(false);
  });

  it("refuses values that are not strings and addresses that are too long", () => {
    expect(parseXUrl(undefined)).toBeNull();
    expect(parseXUrl(42)).toBeNull();
    expect(parseXUrl({ href: `https://x.com/nasa/status/${ID}` })).toBeNull();
    expect(parseXUrl(`https://x.com/nasa/status/${ID}?pad=${"a".repeat(2100)}`)).toBeNull();
  });
});

describe("parseXUrl: profiles", () => {
  it.each([
    ["https://x.com/NASA", "NASA"],
    ["https://x.com/nasa/", "nasa"],
    ["https://twitter.com/nasa?lang=en", "nasa"],
    ["https://x.com/nasa/media", "nasa"],
    ["https://x.com/nasa/with_replies", "nasa"],
    ["https://x.com/nasa/likes", "nasa"],
    ["https://mobile.x.com/nasa/highlights", "nasa"],
    ["x.com/nasa", "nasa"],
  ])("reads %s as the profile of @%s", (input, handle) => {
    expect(parseXUrl(input)).toEqual({ kind: "profile", handle, url: `https://x.com/${handle}` });
  });

  it.each([
    "https://x.com/home",
    "https://x.com/explore",
    "https://x.com/search?q=seo",
    "https://x.com/settings/profile",
    "https://x.com/i/bookmarks",
    "https://x.com/messages",
    "https://x.com/notifications",
    "https://x.com/compose/post",
    "https://x.com/login",
    "https://x.com/tos",
    "https://x.com/hashtag/seo",
    "https://x.com/nasa/followers/extra",
    "https://x.com/nasa/unknown-tab",
    "https://x.com/",
    "https://x.com",
  ])("does not read %s as a profile", (input) => {
    expect(parseXUrl(input)).toBeNull();
  });
});

describe("describePage", () => {
  it("tells posts, profiles, other X pages, other sites and hidden addresses apart", () => {
    expect(describePage(`https://x.com/nasa/status/${ID}`).kind).toBe("post");
    expect(describePage("https://x.com/nasa").kind).toBe("profile");
    expect(describePage("https://x.com/home").kind).toBe("x-other");
    expect(describePage("https://twitter.com/search?q=x").kind).toBe("x-other");
    expect(describePage("https://example.com/nasa/status/1").kind).toBe("elsewhere");
    expect(describePage("chrome://extensions/").kind).toBe("elsewhere");
    expect(describePage("").kind).toBe("unknown");
    expect(describePage(null).kind).toBe("unknown");
    expect(describePage(undefined).kind).toBe("unknown");
  });

  it("knows which pages are on X", () => {
    expect(isXPage("https://x.com/home")).toBe(true);
    expect(isXPage("https://www.twitter.com/")).toBe(true);
    expect(isXPage("https://x.co/home")).toBe(false);
  });
});

describe("small helpers", () => {
  it("checks handles and post ids like the server", () => {
    expect(isHandle("nasa")).toBe(true);
    expect(isHandle("a_b_9")).toBe(true);
    expect(isHandle("@nasa")).toBe(false);
    expect(isHandle("home")).toBe(false);
    expect(isHandle("x".repeat(16))).toBe(false);
    expect(isPostId(ID)).toBe(true);
    expect(isPostId("29700859247")).toBe(true);
    expect(isPostId("29700859246")).toBe(false);
    expect(isPostId("1e20")).toBe(false);
    expect(canonicalPostUrl("nasa", ID)).toBe(`https://x.com/nasa/status/${ID}`);
    expect(canonicalPostUrl(null, ID)).toBe(`https://x.com/i/status/${ID}`);
  });
});

describe("agreement with the server's own parsers", () => {
  const inputs = [
    `https://x.com/NASA/status/${ID}`,
    `https://twitter.com/nasa/status/${ID}?s=20`,
    `https://mobile.twitter.com/nasa/status/${ID}/photo/1`,
    `https://x.com/i/web/status/${ID}`,
    `https://x.com/i/status/${ID}`,
    `x.com/nasa/statuses/${ID}`,
    `https://x.com/explore/status/${ID}`,
    `https://x.com/i/bookmarks/status/${ID}`,
    `https://x.com:8443/nasa/status/${ID}`,
    "https://x.com/nasa/status/123456",
    "https://x.com/NASA",
    "https://x.com/nasa/media",
    "https://x.com/home",
    "https://x.com/compose/post",
    "https://example.com/nasa",
  ];

  it.each(inputs)("whatever the extension sends for %s is accepted by the server as the same post or handle", (input) => {
    const parsed = parseXUrl(input);
    if (parsed?.kind === "post") {
      // Both the canonical address the extension sends and the original link mean the same post to the server.
      expect(parseSavedPostUrl(parsed.url)).toEqual({ id: parsed.id, handle: parsed.handle });
      expect(parseSavedPostUrl(input)?.id).toBe(parsed.id);
      if (parsed.handle) expect(parseHandle(parsed.handle)).toBe(parsed.handle.toLowerCase());
    } else if (parsed?.kind === "profile") {
      expect(parseHandle(parsed.handle)).toBe(parsed.handle.toLowerCase());
      expect(parseHandle(parsed.url)).toBe(parsed.handle.toLowerCase());
      expect(parseSavedPostUrl(input)).toBeNull();
    }
  });

  it("treats every site page the server refuses as a handle as a site page too", () => {
    for (const reserved of RESERVED_HANDLES) expect(RESERVED_PATHS.has(reserved)).toBe(true);
    for (const reserved of RESERVED_PATHS) expect(isHandle(reserved)).toBe(false);
  });
});

describe("right-click menu link patterns", () => {
  it("are well-formed Chrome match patterns on X hosts only", () => {
    for (const pattern of [...POST_LINK_PATTERNS, ...X_LINK_PATTERNS]) {
      expect(pattern).toMatch(/^https:\/\/(?:www\.|mobile\.|m\.)?(?:x|twitter)\.com\/[^\s]*$/);
    }
  });

  it("offer the post items on every post link the extension reads", () => {
    for (const url of [
      `https://x.com/nasa/status/${ID}`,
      `https://twitter.com/nasa/status/${ID}?s=20`,
      `https://mobile.twitter.com/nasa/status/${ID}/photo/1`,
      `https://x.com/i/web/status/${ID}`,
      `https://www.x.com/nasa/statuses/${ID}`,
    ]) {
      expect(parseXUrl(url)?.kind).toBe("post");
      expect(POST_LINK_PATTERNS.some((pattern) => matchesPattern(pattern, url))).toBe(true);
      expect(X_LINK_PATTERNS.some((pattern) => matchesPattern(pattern, url))).toBe(true);
    }
  });

  it("offer only the creator item on profile links and nothing off X", () => {
    for (const url of ["https://x.com/nasa", "https://twitter.com/nasa/media"]) {
      expect(POST_LINK_PATTERNS.some((pattern) => matchesPattern(pattern, url))).toBe(false);
      expect(X_LINK_PATTERNS.some((pattern) => matchesPattern(pattern, url))).toBe(true);
    }
    for (const url of [`https://example.com/nasa/status/${ID}`, `https://t.co/abc`, `https://x.com.evil.example/nasa/status/${ID}`]) {
      expect([...POST_LINK_PATTERNS, ...X_LINK_PATTERNS].some((pattern) => matchesPattern(pattern, url))).toBe(false);
    }
  });
});
