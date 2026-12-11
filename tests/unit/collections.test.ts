import { describe, expect, it } from "vitest";
import { ResearchError } from "@/lib/research/errors";
import { keepRequestedPost } from "@/lib/saved/posts";
import {
  SAVED_LIMITS,
  clampPageSize,
  cleanTag,
  compareSavedOrder,
  decodeSavedCursor,
  encodeSavedCursor,
  isAfterCursor,
  matchesTokens,
  normalizeNote,
  normalizeTags,
  parseSavedPostUrl,
  searchTokens,
  timestampMicros,
} from "@/lib/saved/types";
import { capPerTopic, normalizeWatchlistName, parseGradeSummary, parseWatchHandle, pickActivity, type ActivityCandidate } from "@/lib/watchlists/types";

/** A real X post id published at the given moment. */
function idAt(date: Date, seq = 1): string {
  return String(((BigInt(date.getTime()) - 1288834974657n) << 22n) + BigInt(seq));
}

const ID = idAt(new Date("2026-11-30T09:30:00Z"), 7);

function invalidInput(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(ResearchError);
    expect((err as ResearchError).code).toBe("invalid_input");
    return (err as ResearchError).message;
  }
  throw new Error("expected invalid_input");
}

/* ------------------------------------------------------------------------------------------------
 * Post links
 * ---------------------------------------------------------------------------------------------- */

describe("saved post links", () => {
  it.each([
    [`https://x.com/SomeOne/status/${ID}`, "SomeOne"],
    [`http://twitter.com/someone/status/${ID}`, "someone"],
    [`https://www.x.com/someone/status/${ID}`, "someone"],
    [`https://mobile.twitter.com/someone/status/${ID}`, "someone"],
    [`https://m.x.com/someone/status/${ID}`, "someone"],
    [`x.com/someone/status/${ID}`, "someone"],
    [`twitter.com/someone/status/${ID}?s=20&t=abc`, "someone"],
    [`  https://x.com/someone/status/${ID}/photo/1  `, "someone"],
    [`https://x.com/someone/statuses/${ID}`, "someone"],
    [`https://x.com/i/status/${ID}`, null],
    [`https://twitter.com/i/web/status/${ID}`, null],
    [`https://x.com/someone/status/${ID}#reply`, "someone"],
  ])("accepts %s", (url, handle) => {
    expect(parseSavedPostUrl(url)).toEqual({ id: ID, handle });
  });

  it.each([
    "",
    "   ",
    "https://x.com/someone",
    "https://x.com/search?q=seo",
    `https://example.com/someone/status/${ID}`,
    `https://x.com.evil.example/someone/status/${ID}`,
    `https://evil.example/x.com/someone/status/${ID}`,
    `https://fxtwitter.com/someone/status/${ID}`,
    `https://vxtwitter.com/someone/status/${ID}`,
    `ftp://x.com/someone/status/${ID}`,
    "javascript:alert(1)",
    `https://x.com:8443/someone/status/${ID}`,
    `https://user:secret@x.com/someone/status/${ID}`,
    "https://x.com/someone/status/abc",
    "https://x.com/someone/status/12345678",
    "https://x.com/someone/status/",
    `${ID}`,
    `https://x.com/someone/status/${ID}${"0".repeat(2100)}`,
  ])("rejects %s", (url) => {
    expect(parseSavedPostUrl(url)).toBeNull();
  });

  it("rejects anything that is not text", () => {
    expect(parseSavedPostUrl(undefined)).toBeNull();
    expect(parseSavedPostUrl(42)).toBeNull();
    expect(parseSavedPostUrl({ url: `https://x.com/a/status/${ID}` })).toBeNull();
  });
});

describe("keeping only the requested post from a read", () => {
  const other = idAt(new Date("2026-11-29T09:30:00Z"), 3);

  it("keeps the post asked for and drops thread neighbours", () => {
    const candidates = [
      { id: other, url: `https://x.com/a/status/${other}`, text: "the post it replies to" },
      { id: ID, url: `https://x.com/b/status/${ID}`, text: "the post" },
      { id: ID, url: `https://x.com/b/status/${ID}`, text: "a duplicate" },
    ];
    expect(keepRequestedPost(candidates, ID)).toEqual([candidates[1]]);
  });

  it("recognises the post by its link when the id is missing, and returns nothing when it is absent", () => {
    const byUrl = { url: `https://x.com/b/status/${ID}`, text: "the post" };
    expect(keepRequestedPost([byUrl], ID)).toEqual([byUrl]);
    expect(keepRequestedPost([{ id: other, url: `https://x.com/a/status/${other}` }], ID)).toEqual([]);
    expect(keepRequestedPost([], ID)).toEqual([]);
  });

  it("reads the id the way the ingestion gate does: the link first, never an id given as a number", () => {
    // As a number, a 19-digit id loses precision and names another post; the link is still exact.
    const numeric = { id: Number(ID), url: `https://x.com/b/status/${ID}`, text: "the post" };
    expect(keepRequestedPost([numeric], ID)).toEqual([numeric]);
    expect(keepRequestedPost([{ id: Number(ID), text: "no link" }], ID)).toEqual([]);
    // A link to another post is not the post asked for, whatever id comes with it.
    expect(keepRequestedPost([{ id: ID, url: `https://x.com/a/status/${other}` }], ID)).toEqual([]);
  });
});

/* ------------------------------------------------------------------------------------------------
 * Notes and tags
 * ---------------------------------------------------------------------------------------------- */

describe("tags", () => {
  it("lower-cases, drops a leading #, collapses spaces, trims dashes and removes duplicates", () => {
    expect(normalizeTags(["SEO", "#Hooks", "  long   form  ", "seo", "-video-", "", "   "])).toEqual(["seo", "hooks", "long form", "video"]);
    expect(normalizeTags(["Café", "año-2026"])).toEqual(["café", "año-2026"]);
    expect(normalizeTags(undefined)).toEqual([]);
    expect(normalizeTags(null)).toEqual([]);
    expect(normalizeTags([])).toEqual([]);
  });

  it("allows eight tags and refuses a ninth", () => {
    const eight = ["a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8"];
    expect(normalizeTags(eight)).toHaveLength(8);
    expect(invalidInput(() => normalizeTags([...eight, "a9"]))).toMatch(/up to 8 tags/);
    // Duplicates do not count twice.
    expect(normalizeTags([...eight, "A1"])).toHaveLength(8);
  });

  it("allows 24 characters and refuses 25", () => {
    expect(normalizeTags(["x".repeat(24)])).toEqual(["x".repeat(24)]);
    expect(invalidInput(() => normalizeTags(["x".repeat(25)]))).toMatch(/24 characters/);
  });

  it("refuses characters other than letters, digits, spaces and dashes", () => {
    for (const bad of ["seo,hooks", "seo_tips", "a/b", "<b>", "🔥", "tag!"]) {
      expect(invalidInput(() => normalizeTags([bad]))).toMatch(/letters, numbers, spaces and dashes/);
    }
  });

  it("refuses anything that is not a list of text", () => {
    invalidInput(() => normalizeTags("seo"));
    invalidInput(() => normalizeTags([1, 2]));
    invalidInput(() => normalizeTags({ tag: "seo" }));
  });

  it("cleans one tag for filtering without throwing", () => {
    expect(cleanTag("#SEO")).toEqual({ tag: "seo", problem: null });
    expect(cleanTag("   ")).toEqual({ tag: null, problem: null });
    expect(cleanTag("x".repeat(30)).tag).toBeNull();
    expect(cleanTag("a,b").problem).not.toBeNull();
  });
});

describe("notes", () => {
  it("trims, unifies line endings, removes control characters, keeps up to three blank lines", () => {
    expect(normalizeNote("  Use this hook \r\nnext week\u0000  ")).toBe("Use this hook \nnext week");
    expect(normalizeNote("a\n\n\n\n\n\nb")).toBe("a\n\n\nb");
    expect(normalizeNote("tab\tkept")).toBe("tab\tkept");
  });

  it("treats empty as no note", () => {
    expect(normalizeNote("")).toBeNull();
    expect(normalizeNote("   \n ")).toBeNull();
    expect(normalizeNote(null)).toBeNull();
    expect(normalizeNote(undefined)).toBeNull();
  });

  it("allows 500 characters (an emoji is one) and refuses 501", () => {
    expect(normalizeNote("n".repeat(500))).toHaveLength(500);
    expect(normalizeNote("🔥".repeat(500))).toBe("🔥".repeat(500));
    expect(invalidInput(() => normalizeNote("n".repeat(501)))).toMatch(/500 characters/);
    invalidInput(() => normalizeNote(42));
  });
});

/* ------------------------------------------------------------------------------------------------
 * Search
 * ---------------------------------------------------------------------------------------------- */

describe("search words", () => {
  it("splits, lower-cases and drops @ and # in front of words", () => {
    expect(searchTokens("  SEO  @Hook_Master #tips seo ")).toEqual(["seo", "hook_master", "tips"]);
    expect(searchTokens("")).toEqual([]);
    expect(searchTokens(undefined)).toEqual([]);
    expect(searchTokens("a b c d e f g h i j")).toHaveLength(8);
    expect(searchTokens("x".repeat(500))[0]).toHaveLength(SAVED_LIMITS.queryMax);
  });

  it("needs every word somewhere in the texts", () => {
    expect(matchesTokens(["Great hooks for SEO", null, "@hook_master"], ["seo", "hook_master"])).toBe(true);
    expect(matchesTokens(["Great hooks for SEO"], ["seo", "video"])).toBe(false);
    expect(matchesTokens([], [])).toBe(true);
    expect(matchesTokens([null, undefined, ""], ["seo"])).toBe(false);
  });
});

/* ------------------------------------------------------------------------------------------------
 * Page cursors
 * ---------------------------------------------------------------------------------------------- */

describe("page cursors", () => {
  const A = "2026-12-11T07:39:00.123456+00:00";
  const B = "2026-12-11T07:39:00.123457+00:00";
  const U1 = "0b7f0b1e-0000-4000-8000-000000000001";
  const U2 = "0b7f0b1e-0000-4000-8000-000000000002";

  it("round-trips exactly, microseconds included", () => {
    const cursor = { at: A, id: U1 };
    const encoded = encodeSavedCursor(cursor);
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeSavedCursor(encoded)).toEqual(cursor);
    expect(decodeSavedCursor(encodeSavedCursor({ at: "2026-12-11T07:39:00Z", id: U2.toUpperCase() }))).toEqual({ at: "2026-12-11T07:39:00Z", id: U2 });
  });

  it("treats no cursor as the first page", () => {
    expect(decodeSavedCursor(null)).toBeNull();
    expect(decodeSavedCursor(undefined)).toBeNull();
    expect(decodeSavedCursor("")).toBeNull();
  });

  it("refuses anything it did not make", () => {
    const b64 = (s: string) => btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    for (const bad of [
      "not a cursor",
      "%%%",
      b64(`${A}|not-a-uuid`),
      b64(`yesterday|${U1}`),
      b64(`${A}|${U1}),id.gt.(0`),
      b64(`${A}"|${U1}`),
      b64(U1),
      "A".repeat(300),
    ]) {
      expect(() => decodeSavedCursor(bad)).toThrow(ResearchError);
    }
  });

  it("reads database timestamps to the microsecond in any offset form", () => {
    expect(timestampMicros("2026-12-11T07:39:00Z")).toBe(Date.parse("2026-12-11T07:39:00Z") * 1000);
    expect(timestampMicros(A)).toBe(Date.parse("2026-12-11T07:39:00Z") * 1000 + 123456);
    expect(timestampMicros("2026-12-11 07:39:00.5+00")).toBe(Date.parse("2026-12-11T07:39:00Z") * 1000 + 500000);
    expect(timestampMicros("2026-12-11T13:09:00+0530")).toBe(Date.parse("2026-12-11T07:39:00Z") * 1000);
    expect(timestampMicros("2026-12-11")).toBeNull();
    expect(timestampMicros("soon")).toBeNull();
  });

  it("orders newest first, then by id, like the database", () => {
    const items = [
      { at: A, id: U1 },
      { at: B, id: U1 },
      { at: A, id: U2 },
    ];
    expect([...items].sort(compareSavedOrder)).toEqual([
      { at: B, id: U1 },
      { at: A, id: U2 },
      { at: A, id: U1 },
    ]);
    expect(isAfterCursor({ at: A, id: U1 }, { at: A, id: U2 })).toBe(true);
    expect(isAfterCursor({ at: B, id: U1 }, { at: A, id: U2 })).toBe(false);
    expect(isAfterCursor({ at: A, id: U2 }, { at: A, id: U2 })).toBe(false);
    expect(isAfterCursor({ at: A, id: U2 }, null)).toBe(true);
  });

  it("keeps page sizes between 1 and 50", () => {
    expect(clampPageSize(undefined)).toBe(20);
    expect(clampPageSize(0)).toBe(1);
    expect(clampPageSize(7.9)).toBe(7);
    expect(clampPageSize(500)).toBe(50);
    expect(clampPageSize(Number.NaN)).toBe(20);
  });
});

/* ------------------------------------------------------------------------------------------------
 * Watchlists
 * ---------------------------------------------------------------------------------------------- */

describe("watchlist names and handles", () => {
  it("cleans names and enforces 1–60 characters", () => {
    expect(normalizeWatchlistName("  My   creators\n ")).toBe("My creators");
    expect(normalizeWatchlistName("n".repeat(60))).toHaveLength(60);
    expect(invalidInput(() => normalizeWatchlistName("n".repeat(61)))).toMatch(/60 characters/);
    invalidInput(() => normalizeWatchlistName("   "));
    invalidInput(() => normalizeWatchlistName(null));
  });

  it.each([
    ["@SomeOne", "SomeOne"],
    ["someone", "someone"],
    ["https://x.com/someone", "someone"],
    ["https://twitter.com/someone?lang=en", "someone"],
    ["x.com/someone", "someone"],
    ["https://m.x.com/someone", "someone"],
    [`https://x.com/someone/status/${ID}`, "someone"],
  ])("reads the handle in %s", (input, handle) => {
    expect(parseWatchHandle(input)).toBe(handle);
  });

  it.each(["", "https://example.com/someone", "https://x.com/i/status/1", "https://x.com/home", "has space", "x".repeat(16), "https://x.com/"])("refuses %s", (input) => {
    expect(parseWatchHandle(input)).toBeNull();
  });

  it("reads a stored public grade summary and nothing else", () => {
    expect(parseGradeSummary({ grade: "B", score: 61, postsMeasured: 18, generated_at: "2026-12-01T00:00:00Z" })).toEqual({
      grade: "B",
      score: 61,
      postsMeasured: 18,
      generatedAt: "2026-12-01T00:00:00Z",
    });
    expect(parseGradeSummary({ grade: "Z", score: 61, postsMeasured: 18, generated_at: "x" })).toBeNull();
    expect(parseGradeSummary(null)).toBeNull();
  });
});

describe("watchlist activity", () => {
  const c = (id: string, creatorId: string, hoursAgo: number, group: 0 | 1 | 2): ActivityCandidate => ({ id, creatorId, postedAt: 1_000_000_000 - hoursAgo * 3_600_000, group });

  it("puts proven examples first, then early signals, newest first within each", () => {
    const picked = pickActivity([c("d1", "a", 1, 2), c("e1", "a", 5, 1), c("p1", "a", 30, 0), c("p2", "b", 2, 0)], { perCreator: 5, total: 40 });
    expect(picked.map((p) => p.id)).toEqual(["p2", "p1", "e1", "d1"]);
  });

  it("keeps at most five per creator and forty in all, choosing each creator's best", () => {
    const many: ActivityCandidate[] = [];
    for (let creator = 0; creator < 12; creator++) {
      for (let i = 0; i < 8; i++) many.push(c(`c${creator}-${i}`, `cr${creator}`, i, i === 7 ? 0 : 2));
    }
    const picked = pickActivity(many, { perCreator: 5, total: 40 });
    expect(picked).toHaveLength(40);
    const perCreator = new Map<string, number>();
    for (const p of picked) perCreator.set(p.creatorId, (perCreator.get(p.creatorId) ?? 0) + 1);
    expect(Math.max(...perCreator.values())).toBeLessThanOrEqual(5);
    // Every creator's oldest post is its only proven one, and it is never dropped for a newer ordinary one.
    expect(picked.filter((p) => p.group === 0)).toHaveLength(12);
    expect(picked.slice(0, 12).every((p) => p.group === 0)).toBe(true);
  });

  it("caps findings per topic in the given order", () => {
    const items = ["t1", "t1", "t2", "t1", "t1", "t2", "t3"].map((topicId, i) => ({ topicId, n: i }));
    expect(capPerTopic(items, 3).map((x) => x.n)).toEqual([0, 1, 2, 3, 5, 6]);
  });
});
