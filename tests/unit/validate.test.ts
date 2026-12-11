import { describe, expect, it } from "vitest";
import { isPlausiblePostId, normalizeHandle, parsePostUrl, postIdToDate } from "@/lib/intel/snowflake";
import { citedPostIds, cleanCount, cleanText, responseTrust, sanitizeMetrics, validateCandidates } from "@/lib/intel/validate";

const NOW = new Date("2026-12-10T12:00:00Z");

/** Build a real snowflake id for a given moment. */
function idAt(date: Date, seq = 1): string {
  return String(((BigInt(date.getTime()) - 1288834974657n) << 22n) + BigInt(seq));
}

const T1 = new Date("2026-12-08T09:30:00Z");
const ID1 = idAt(T1, 11);
const ID2 = idAt(new Date("2026-12-09T18:00:00Z"), 12);

describe("post ids carry their own publish time", () => {
  it("decodes a known public post id", () => {
    // https://x.com/jack/status/20 predates snowflakes; a modern id decodes exactly.
    expect(postIdToDate("20")).toBeNull();
    expect(postIdToDate(ID1)?.toISOString()).toBe(T1.toISOString());
    expect(postIdToDate("1212092628029698048")?.toISOString().slice(0, 10)).toBe("2019-12-31");
  });

  it("rejects ids from the future and non-ids", () => {
    expect(isPlausiblePostId(idAt(new Date("2027-06-01T00:00:00Z")), NOW)).toBe(false);
    expect(isPlausiblePostId(ID1, NOW)).toBe(true);
    expect(isPlausiblePostId("abc", NOW)).toBe(false);
    expect(isPlausiblePostId("123", NOW)).toBe(false);
  });

  it("parses post URLs and nothing else", () => {
    expect(parsePostUrl(`https://x.com/SomeOne/status/${ID1}?s=20`)).toEqual({ id: ID1, handle: "SomeOne" });
    expect(parsePostUrl(`https://twitter.com/i/web/status/${ID1}`)).toEqual({ id: ID1, handle: null });
    expect(parsePostUrl(`https://x.com/i/status/${ID1}`)).toEqual({ id: ID1, handle: null });
    expect(parsePostUrl(`https://evil.example/x.com/a/status/${ID1}`)).toBeNull();
    expect(parsePostUrl(`https://x.com.evil.example/a/status/${ID1}`)).toBeNull();
    expect(parsePostUrl("https://x.com/someone")).toBeNull();
    expect(parsePostUrl("javascript:alert(1)")).toBeNull();
  });

  it("normalizes handles", () => {
    expect(normalizeHandle("@Legiit")).toBe("Legiit");
    expect(normalizeHandle(" https://x.com/Legiit/ ")).toBe("Legiit");
    expect(normalizeHandle("not a handle")).toBeNull();
    expect(normalizeHandle("waytoolonghandle_123")).toBeNull();
    expect(normalizeHandle("search")).toBeNull();
  });
});

describe("numbers", () => {
  it("treats anything unusable as unknown", () => {
    expect(cleanCount(12.4)).toBe(12);
    expect(cleanCount("1,204")).toBe(1204);
    expect(cleanCount(-1)).toBeNull();
    expect(cleanCount(Number.NaN)).toBeNull();
    expect(cleanCount("12K")).toBeNull();
    expect(cleanCount(null)).toBeNull();
    expect(cleanCount(undefined)).toBeNull();
    expect(cleanCount(9e12)).toBeNull();
  });

  it("keeps unknown separate from zero", () => {
    const { metrics, flags } = sanitizeMetrics({ views: null, likes: 0, replies: undefined });
    expect(metrics.views).toBeNull();
    expect(metrics.likes).toBe(0);
    expect(metrics.replies).toBeNull();
    expect(flags).toEqual([]);
  });

  it("does not trust impossible combinations", () => {
    expect(sanitizeMetrics({ views: 0, likes: 40 })).toMatchObject({ metrics: { views: null, likes: 40 }, flags: ["views_zero_treated_unknown"] });
    expect(sanitizeMetrics({ views: 10, likes: 400 })).toMatchObject({ metrics: { views: null, likes: 400 }, flags: ["likes_exceed_views"] });
    expect(sanitizeMetrics({ views: 100, likes: 90, replies: 90, reposts: 90 }).flags).toContain("interactions_exceed_views");
    expect(sanitizeMetrics({ views: "lots" }).flags).toContain("bad_views");
  });
});

describe("text is data", () => {
  it("strips control and invisible characters and caps the length", () => {
    expect(cleanText("  hello\u0000​ world\r\n\r\n\r\n\r\n\r\nnext  ")).toBe("hello world\n\n\nnext");
    expect(cleanText("x".repeat(30_000)).length).toBe(25_000);
    expect(cleanText(42)).toBe("");
  });
});

describe("validating a provider response", () => {
  const citations = [`https://x.com/i/status/${ID1}`, `https://x.com/creator_two/status/${ID2}`];

  it("accepts cited, well-formed posts and derives the publish time from the id", () => {
    const { accepted, rejected } = validateCandidates(
      [{ url: `https://x.com/creator_one/status/${ID1}`, handle: "@creator_one", text: "A real post", postedAt: "2026-12-08", views: 5200, likes: 61, authorFollowers: 1800, postType: "original", mediaType: "image" }],
      { citations, requireCitations: true, now: NOW },
    );
    expect(rejected).toEqual([]);
    expect(accepted).toHaveLength(1);
    expect(accepted[0]).toMatchObject({ platformPostId: ID1, handle: "creator_one", cited: true, postType: "original", mediaType: "image", authorFollowers: 1800 });
    expect(accepted[0].postedAt.toISOString()).toBe(T1.toISOString());
    expect(accepted[0].url).toBe(`https://x.com/creator_one/status/${ID1}`);
    expect(accepted[0].flags).toEqual([]);
  });

  it("flags a publish date that disagrees with the id, and keeps the id's date", () => {
    const { accepted } = validateCandidates([{ id: ID1, handle: "creator_one", text: "t", postedAt: "2026-11-01T00:00:00Z", views: 100 }], { citations, requireCitations: true, now: NOW });
    expect(accepted[0].flags).toContain("date_mismatch");
    expect(accepted[0].postedAt.toISOString()).toBe(T1.toISOString());
  });

  it("rejects posts the provider did not cite when citations are required", () => {
    const uncited = idAt(new Date("2026-12-07T00:00:00Z"), 99);
    const strict = validateCandidates([{ id: uncited, handle: "someone", text: "t" }], { citations, requireCitations: true, now: NOW });
    expect(strict.accepted).toHaveLength(0);
    expect(strict.rejected[0].reason).toBe("not_cited");
    const lenient = validateCandidates([{ id: uncited, handle: "someone", text: "t" }], { citations, requireCitations: false, now: NOW });
    expect(lenient.accepted[0]).toMatchObject({ cited: false });
    expect(lenient.accepted[0].flags).toContain("not_cited");
  });

  it("rejects invented or inconsistent identities", () => {
    const { accepted, rejected } = validateCandidates(
      [
        { id: "12345", handle: "a", text: "t" },
        { id: idAt(new Date("2031-01-01T00:00:00Z")), handle: "a", text: "t" },
        { url: `https://x.com/creator_one/status/${ID1}`, id: ID2, handle: "creator_one", text: "t" },
        { url: `https://x.com/creator_one/status/${ID1}`, handle: "someone_else", text: "t" },
        { id: ID1, text: "no handle" },
        { id: ID2, handle: "creator_two", text: "   " },
        "not an object",
        { handle: "x", text: "no id" },
      ],
      { citations, requireCitations: true, now: NOW },
    );
    expect(accepted).toHaveLength(0);
    expect(rejected.map((r) => r.reason)).toEqual(["invalid_id", "implausible_id", "id_url_mismatch", "handle_mismatch", "missing_handle", "empty_text", "not_an_object", "missing_id"]);
  });

  it("merges duplicates, keeping the more complete record", () => {
    const { accepted, duplicates } = validateCandidates(
      [
        { id: ID1, handle: "creator_one", text: "t", likes: 5 },
        { id: ID1, handle: "creator_one", text: "t", likes: 5, views: 900, replies: 1 },
      ],
      { citations, requireCitations: true, now: NOW },
    );
    expect(duplicates).toBe(1);
    expect(accepted).toHaveLength(1);
    expect(accepted[0].metrics.views).toBe(900);
  });

  it("zero followers and zero views are unknown, not facts", () => {
    const { accepted } = validateCandidates([{ id: ID1, handle: "creator_one", text: "t", views: 0, likes: 3, authorFollowers: 0 }], { citations, requireCitations: true, now: NOW });
    expect(accepted[0].metrics.views).toBeNull();
    expect(accepted[0].authorFollowers).toBeNull();
    expect(accepted[0].flags).toEqual(expect.arrayContaining(["views_zero_treated_unknown", "followers_zero_treated_unknown"]));
  });

  it("respects the requested time window", () => {
    const { rejected } = validateCandidates([{ id: ID1, handle: "creator_one", text: "t" }], { citations, requireCitations: true, now: NOW, notBefore: new Date("2026-12-09T00:00:00Z") });
    expect(rejected[0].reason).toBe("too_old");
  });

  it("reads citation lists in either form", () => {
    expect([...citedPostIds([...citations, ID1, "https://example.com", 5 as unknown as string])].sort()).toEqual([ID1, ID2].sort());
  });

  it("marks a mostly-invented response as suspicious", () => {
    const result = validateCandidates(
      [
        { id: "111", handle: "a", text: "t" },
        { id: "222", handle: "b", text: "t" },
        { id: "333", handle: "c", text: "t" },
        { id: ID1, handle: "creator_one", text: "t" },
      ],
      { citations, requireCitations: true, now: NOW },
    );
    expect(responseTrust(result).suspicious).toBe(true);
  });
});
