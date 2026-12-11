import { describe, expect, it } from "vitest";
import {
  buildAngleMemory,
  chooseConfirmations,
  chooseFollowerLookups,
  chooseVerifyCreators,
  confirmVerdict,
  dominantHandles,
  isConfirmMarker,
  isOffTopicReason,
  knownInteractions,
  offTopicKind,
  offTopicReason,
  orderMeasureCandidates,
  perRoundYield,
  REASON,
  sameNumbers,
  sameText,
  type MemoryPost,
  type MemorySearch,
} from "@/lib/research/engine/memory";

function search(id: string, round: number, status: MemorySearch["status"], extra: Partial<MemorySearch> = {}): MemorySearch {
  return {
    id,
    round,
    angle: { key: `angle-${id}`, purpose: `Purpose ${id}`, intent: "top_content", queries: [`query ${id}`] },
    status,
    leads: null,
    notes: null,
    ...extra,
  };
}

function post(searchId: string | null, handle: string, extra: Partial<MemoryPost> = {}): MemoryPost {
  return { searchId, handle, relevance: 0.8, role: "discussion", rejectReason: null, classification: "discussion", proven: false, ...extra };
}

describe("per-round yield", () => {
  it("counts by round, puts library posts in round 1 and is the same however often it runs", () => {
    const items = [
      { round: 0, proven: true },
      { round: 1, proven: false },
      { round: 2, proven: true },
      { round: 2, proven: true },
      { round: 3, proven: true },
    ];
    const once = perRoundYield(items, 2);
    expect(once).toEqual({ provenByRound: [1, 2], relevantByRound: [2, 2] });
    expect(perRoundYield(items, 2)).toEqual(once);
    expect(perRoundYield([], 3)).toEqual({ provenByRound: [0, 0, 0], relevantByRound: [0, 0, 0] });
  });
});

describe("dominant handles", () => {
  it("names accounts that supplied at least 40% of an angle's posts, only from 5 posts up", () => {
    expect(dominantHandles(["a", "a", "b", "c", "d"])).toEqual(["a"]);
    expect(dominantHandles(["A", "a", "b", "b", "c"])).toEqual(["a", "b"]);
    expect(dominantHandles(["a", "a", "a", "a"])).toEqual([]);
    expect(dominantHandles(["a", "b", "c", "d", "e", "f"])).toEqual([]);
  });
});

describe("angle memory", () => {
  it("summarises what each settled angle achieved", () => {
    const searches = [
      search("s1", 1, "done", { leads: { next_queries: ["next"], related_topics: [], creators: ["anna"] }, notes: "found plenty" }),
      search("s2", 1, "failed"),
      search("s3", 1, "skipped"),
      search("s4", 2, "running"),
      search("s5", 1, "reused"),
    ];
    const posts: MemoryPost[] = [
      post("s1", "anna", { role: "example", classification: "verified_outlier", proven: true }),
      post("s1", "anna", { role: "example", classification: "emerging" }),
      post("s1", "Anna"),
      post("s1", "ben", { relevance: 0.1, role: "rejected", rejectReason: offTopicReason("promotion") }),
      post("s1", "cara", { relevance: 0.15, role: "rejected", rejectReason: offTopicReason("promotion") }),
      post("s1", "dan", { relevance: 0.2, role: "rejected", rejectReason: offTopicReason("different meaning of the word") }),
      post("s1", "eve", { relevance: 0.9, role: "rejected", rejectReason: REASON.lowReach, classification: "unqualified" }),
      post("s5", "fay", { role: "rejected", rejectReason: REASON.mismatch, proven: true }),
      post(null, "lib"),
    ];
    const memory = buildAngleMemory(searches, posts, { minRelevance: 0.6 });
    expect(memory.map((m) => [m.key, m.status])).toEqual([
      ["angle-s1", "done"],
      ["angle-s2", "failed"],
      ["angle-s3", "failed"],
      ["angle-s5", "reused"],
    ]);
    const first = memory[0];
    expect(first.found).toBe(7);
    expect(first.onTopic).toBe(4);
    expect(first.proven).toBe(1);
    expect(first.emerging).toBe(1);
    expect(first.offTopicReasons).toEqual(["promotion", "different meaning of the word"]);
    expect(first.dominantHandles).toEqual(["anna"]);
    expect(first.leads.creators).toEqual(["anna"]);
    expect(first.notes).toBe("found plenty");
    expect(memory[1]).toMatchObject({ found: 0, onTopic: 0, dominantHandles: [], leads: { next_queries: [], related_topics: [], creators: [] } });
    // A post set aside after a second read never counts as proven or on topic.
    expect(memory[3]).toMatchObject({ found: 1, onTopic: 0, proven: 0 });
  });
});

describe("reject reasons", () => {
  it("keeps the judge's off-topic label", () => {
    expect(offTopicReason("  Promotion ")).toBe("off_topic:promotion");
    expect(offTopicReason(null)).toBe("off_topic");
    expect(isOffTopicReason("off_topic")).toBe(true);
    expect(isOffTopicReason(REASON.lowReach)).toBe(false);
    expect(offTopicKind("off_topic")).toBe("unrelated");
    expect(offTopicKind("off_topic:promotion")).toBe("promotion");
    expect(offTopicKind(REASON.noText)).toBeNull();
    expect(isConfirmMarker(REASON.confirmed)).toBe(true);
    expect(isConfirmMarker(REASON.mismatch)).toBe(false);
  });
});

describe("posts to read again for their numbers", () => {
  it("puts known interactions first (more first), then relevance, then newer", () => {
    const at = (iso: string) => new Date(iso);
    const ordered = orderMeasureCandidates([
      { postId: "none-old", interactions: null, relevance: 0.9, postedAt: at("2026-12-01T00:00:00Z") },
      { postId: "few", interactions: 3, relevance: 0.7, postedAt: at("2026-12-01T00:00:00Z") },
      { postId: "many", interactions: 300, relevance: 0.6, postedAt: at("2026-12-01T00:00:00Z") },
      { postId: "none-new", interactions: null, relevance: 0.9, postedAt: at("2026-12-09T00:00:00Z") },
      { postId: "none-less", interactions: null, relevance: 0.95, postedAt: at("2026-11-01T00:00:00Z") },
      { postId: "zero", interactions: 0, relevance: 0.99, postedAt: at("2026-12-10T00:00:00Z") },
    ]);
    expect(ordered.map((c) => c.postId)).toEqual(["many", "few", "zero", "none-less", "none-new", "none-old"]);
  });

  it("adds up the interaction counts that are known", () => {
    expect(knownInteractions({ views: null, likes: 10, replies: null, reposts: 2, quotes: null, bookmarks: 99 })).toBe(12);
    expect(knownInteractions({ views: 5, likes: null, replies: null, reposts: null, quotes: null, bookmarks: null })).toBeNull();
  });
});

describe("creators to compare with their usual results", () => {
  it("takes distinct creators of promising posts, best post first, leaving out creators already checked", () => {
    const ids = chooseVerifyCreators(
      [
        { creatorId: "c1", score: 50, needsBaseline: true },
        { creatorId: "c2", score: 90, needsBaseline: true },
        { creatorId: "c1", score: 95, needsBaseline: true },
        { creatorId: "c3", score: 99, needsBaseline: false },
        { creatorId: "c4", score: 80, needsBaseline: true },
        { creatorId: "c5", score: 70, needsBaseline: true },
      ],
      { exclude: new Set(["c4"]), limit: 3 },
    );
    expect(ids).toEqual(["c1", "c2", "c5"]);
    expect(chooseVerifyCreators([{ creatorId: "c1", score: 1, needsBaseline: true }], { exclude: new Set(), limit: 0 })).toEqual([]);
  });
});

describe("follower lookups", () => {
  it("looks up creators of the strongest featured posts whose follower count is unknown", () => {
    const ids = chooseFollowerLookups(
      [
        { creatorId: "a", weight: 10, followersKnown: false },
        { creatorId: "b", weight: 50, followersKnown: true },
        { creatorId: "c", weight: 40, followersKnown: false },
        { creatorId: "a", weight: 60, followersKnown: false },
        { creatorId: "d", weight: 30, followersKnown: false },
      ],
      { exclude: new Set(["d"]), limit: 5 },
    );
    expect(ids).toEqual(["a", "c"]);
  });
});

describe("confirming featured posts", () => {
  it("follows the report's picks: strongest first, a few per creator, then small accounts it may swap in", () => {
    const items = [
      { postId: "big1", creatorKey: "big", weight: 100, smallAccount: false },
      { postId: "big2", creatorKey: "big", weight: 99, smallAccount: false },
      { postId: "big3", creatorKey: "big", weight: 98, smallAccount: false },
      { postId: "mid1", creatorKey: "mid", weight: 90, smallAccount: false },
      { postId: "mid2", creatorKey: "mid", weight: 80, smallAccount: false },
      { postId: "small1", creatorKey: "small", weight: 10, smallAccount: true },
      { postId: "small2", creatorKey: "tiny", weight: 9, smallAccount: true },
    ];
    expect(chooseConfirmations(items, { limit: 3, maxPerCreator: 2 })).toEqual(["big1", "big2", "mid1", "small1"]);
    expect(chooseConfirmations(items, { limit: 6, maxPerCreator: 2, first: "small2" })).toEqual(["small2", "big1", "big2", "mid1", "mid2", "small1"]);
    expect(chooseConfirmations(items, { limit: 0, maxPerCreator: 2 })).toEqual([]);
  });

  it("keeps a post when the author matches and the text or the numbers agree", () => {
    const stored = { handle: "Anna", text: "Five things I learned shipping a sourdough bakery https://t.co/x", metrics: { likes: 1000, views: 50_000 } };
    expect(confirmVerdict(stored, null)).toBe("not_returned");
    expect(confirmVerdict(stored, { ...stored, handle: "someone" })).toBe("author_mismatch");
    expect(confirmVerdict(stored, { handle: "anna", text: "five things I learned shipping a sourdough bakery!", metrics: { likes: null, views: null } })).toBe("confirmed");
    // An article post comes back with the article's text: the numbers decide.
    expect(confirmVerdict(stored, { handle: "anna", text: "A long article body that starts differently", metrics: { likes: 1050, views: 52_000 } })).toBe("confirmed");
    expect(confirmVerdict(stored, { handle: "anna", text: "Something else entirely", metrics: { likes: 10, views: 400 } })).toBe("content_mismatch");
  });

  it("compares texts and numbers with tolerance", () => {
    expect(sameText("Hello, world! https://t.co/abc", "hello world")).toBe(true);
    expect(sameText("", "hello")).toBe(false);
    expect(sameNumbers({ likes: 100, views: 1000 }, { likes: 104, views: 1150 })).toBe(true);
    expect(sameNumbers({ likes: 100, views: 10_000 }, { likes: 100, views: 12_000 })).toBe(false);
    expect(sameNumbers({ likes: 3, views: null }, { likes: 8, views: 500 })).toBe(true);
    expect(sameNumbers({ likes: null, views: 100 }, { likes: 1, views: 100 })).toBe(false);
  });
});
