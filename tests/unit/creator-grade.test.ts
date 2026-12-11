import { describe, expect, it } from "vitest";
import {
  FOLLOWER_CHANGE_NOTE,
  computeCreatorStats,
  enforceAssessment,
  gradeFromStats,
  letterFor,
  measureFollowerChange,
  publicGradeSummary,
  reportLimitations,
  supportForReport,
  statsForWriting,
  type GradePost,
  type StatsInput,
} from "@/lib/creators/grade";
import { handleLikePattern, parseHandle, profileLink } from "@/lib/creators/handles";
import { CreatorReportSchema, PUBLIC_DATA_LIMITATION, type CreatorStats } from "@/lib/creators/types";
import type { AssessmentFlags, Classification, MediaType, PostType } from "@/lib/intel/types";
import type { GradeDraft } from "@/lib/xai/types";

const NOW = new Date("2026-06-01T12:00:00.000Z");
const HOUR = 3_600_000;
const DAY = 86_400_000;

function flags(partial: Partial<AssessmentFlags> = {}): AssessmentFlags {
  return {
    viewsUnavailable: false,
    typicalForAccount: false,
    largeAccountUnverified: false,
    stillGrowing: false,
    exceptional: false,
    smallAccount: false,
    belowAccountUsual: false,
    weakEngagement: false,
    needsBaseline: false,
    ...partial,
  };
}

type PostSpec = {
  daysAgo: number;
  views: number | null;
  likes?: number | null;
  replies?: number | null;
  type?: PostType;
  media?: MediaType;
  cls?: Classification | null;
  flags?: Partial<AssessmentFlags>;
  /** Hours between publication and observation; null = never observed. */
  observedAfterHours?: number | null;
};

let seq = 0;
function post(spec: PostSpec): GradePost {
  const postedAt = new Date(NOW.getTime() - spec.daysAgo * DAY);
  const after = spec.observedAfterHours === undefined ? Math.min(spec.daysAgo * 24, 72) : spec.observedAfterHours;
  return {
    id: `p${++seq}`,
    postedAt,
    observedAt: after === null ? null : new Date(postedAt.getTime() + after * HOUR),
    postType: spec.type ?? "original",
    mediaType: spec.media ?? "none",
    metrics: { views: spec.views, likes: spec.likes ?? null, replies: spec.replies ?? null, reposts: null, quotes: null, bookmarks: null },
    assessment: spec.cls ? { classification: spec.cls, flags: flags(spec.flags) } : null,
  };
}

function input(posts: GradePost[], extra: Partial<StatsInput> = {}): StatsInput {
  return {
    posts,
    followers: null,
    followersObservedAt: null,
    followerHistory: [],
    baseline: null,
    windowDays: 60,
    settleHours: 24,
    now: NOW,
    ...extra,
  };
}

const RELIABLE = { reliability: "reliable" as const, sampleSize: 12, medianViews: 1000, windowDays: 60, computedAt: NOW };

describe("computeCreatorStats", () => {
  it("measures a fixed set exactly", () => {
    const posts = [
      post({ daysAgo: 2, views: 1000, likes: 10 }),
      post({ daysAgo: 4, views: 2000, likes: 40 }),
      post({ daysAgo: 6, views: 3000, likes: 30 }),
      post({ daysAgo: 8, views: 4000, likes: 80 }),
      post({ daysAgo: 10, views: 5000, likes: 50 }),
      // Still young: measured (counts towards best views) but left out of the usual figures.
      post({ daysAgo: 0.1, views: 90_000, likes: 900, observedAfterHours: 2 }),
      // No view count: read, not measured.
      post({ daysAgo: 3, views: null, likes: 5 }),
      // A reply is read but never compared with originals.
      post({ daysAgo: 5, views: 70_000, likes: 7, type: "reply" }),
      // Outside the window.
      post({ daysAgo: 90, views: 99_999, likes: 1 }),
    ];
    const s = computeCreatorStats(input(posts, { followers: 10_000, followersObservedAt: NOW }));
    expect(s.posts_read).toBe(8);
    expect(s.posts_measured).toBe(6);
    expect(s.posts_settled).toBe(5);
    expect(s.posts_without_views).toBe(1);
    expect(s.median_views).toBe(3000);
    expect(s.best_views).toBe(90_000);
    // Rates 0.01, 0.02, 0.01, 0.02, 0.01 → median 0.01.
    expect(s.median_engagement_rate).toBe(0.01);
    // 1000..5000 around a median of 3000: 2000, 3000, 4000, 5000 are within [1500, 6000].
    expect(s.consistency).toBe(0.8);
    expect(s.follower_count).toBe(10_000);
    expect(s.reach_per_follower).toBe(0.3);
    expect(s.followers_observed_at).toBe(NOW.toISOString());
    // 7 originals in the window; the oldest is 10 days old → 7 / 10 × 7.
    expect(s.posts_per_week).toBe(4.9);
    expect(s.originals_share).toBe(0.875);
    expect(s.usual).toBeNull();
  });

  it("keeps every unobserved figure null", () => {
    const s = computeCreatorStats(input([]));
    expect(s.posts_read).toBe(0);
    expect(s.posts_measured).toBe(0);
    expect(s.median_views).toBeNull();
    expect(s.best_views).toBeNull();
    expect(s.median_engagement_rate).toBeNull();
    expect(s.posts_per_week).toBeNull();
    expect(s.consistency).toBeNull();
    expect(s.follower_count).toBeNull();
    expect(s.followers_observed_at).toBeNull();
    expect(s.reach_per_follower).toBeNull();
    expect(s.follower_change).toBeNull();
    expect(s.originals_share).toBeNull();

    // Views without interactions: no engagement rate is invented.
    const noLikes = computeCreatorStats(input([post({ daysAgo: 3, views: 500, likes: null }), post({ daysAgo: 4, views: 700, likes: null })]));
    expect(noLikes.median_views).toBe(600);
    expect(noLikes.median_engagement_rate).toBeNull();
    expect(noLikes.posts_per_week).toBeNull();
    expect(noLikes.consistency).toBeNull();
  });

  it("counts high performers only when they are proven examples", () => {
    const posts = [
      post({ daysAgo: 2, views: 50_000, likes: 500, cls: "verified_outlier", media: "video" }),
      post({ daysAgo: 3, views: 9000, likes: 90, cls: "high_performer", media: "image" }),
      post({ daysAgo: 4, views: 9000, likes: 90, cls: "high_performer", flags: { typicalForAccount: true } }),
      post({ daysAgo: 5, views: 800, likes: 8, cls: "emerging" }),
      post({ daysAgo: 6, views: 800, likes: 8, cls: "unqualified" }),
    ];
    const s = computeCreatorStats(input(posts, { baseline: RELIABLE }));
    expect(s.breakout_count).toBe(1);
    expect(s.high_performer_count).toBe(1);
    expect(s.emerging_count).toBe(1);
    expect(s.top_formats).toEqual([
      { media_type: "image", count: 1 },
      { media_type: "video", count: 1 },
    ]);
    expect(s.usual).toEqual({ reliability: "reliable", sample_size: 12, median_views: 1000, window_days: 60, computed_at: NOW.toISOString() });
  });
});

describe("follower change", () => {
  const at = (hoursAgo: number, followers: number) => ({ observedAt: new Date(NOW.getTime() - hoursAgo * HOUR), followers });

  it("needs two real observations at least a day apart", () => {
    expect(measureFollowerChange([], 60)).toEqual({ change: null, note: FOLLOWER_CHANGE_NOTE });
    expect(measureFollowerChange([at(1, 5000)], 60)).toEqual({ change: null, note: FOLLOWER_CHANGE_NOTE });
    expect(measureFollowerChange([at(10, 5000), at(1, 5100)], 60)).toEqual({ change: null, note: FOLLOWER_CHANGE_NOTE });
  });

  it("measures between the oldest observation in the window and the latest", () => {
    const result = measureFollowerChange([at(24 * 90, 3000), at(24 * 20, 4000), at(24 * 10, 4500), at(0, 5000)], 60);
    expect(result.note).toBeNull();
    expect(result.change).toMatchObject({ from_followers: 4000, to_followers: 5000, change: 1000, days: 20 });
  });

  it("is carried into the statistics only when measured", () => {
    const one = computeCreatorStats(input([], { followerHistory: [at(1, 5000)] }));
    expect(one.follower_change).toBeNull();
    expect(one.follower_change_note).toBe(FOLLOWER_CHANGE_NOTE);
    const two = computeCreatorStats(input([], { followerHistory: [at(48, 4900), at(0, 5000)] }));
    expect(two.follower_change?.change).toBe(100);
    expect(two.follower_change_note).toBeNull();
  });
});

function baseStats(overrides: Partial<CreatorStats> = {}): CreatorStats {
  return {
    window_days: 60,
    posts_read: 20,
    posts_measured: 20,
    posts_settled: 18,
    posts_without_views: 0,
    originals_share: 1,
    median_views: 2000,
    best_views: 20_000,
    median_engagement_rate: 0.01,
    breakout_count: 1,
    high_performer_count: 1,
    emerging_count: 0,
    posts_per_week: 3,
    consistency: 0.6,
    follower_count: 20_000,
    followers_observed_at: NOW.toISOString(),
    follower_change: null,
    follower_change_note: FOLLOWER_CHANGE_NOTE,
    reach_per_follower: 0.1,
    top_formats: [],
    usual: { reliability: "reliable", sample_size: 20, median_views: 2000, window_days: 60, computed_at: NOW.toISOString() },
    ...overrides,
  };
}

const score = (s: CreatorStats) => gradeFromStats(s, { minSample: 8 }).score as number;

describe("gradeFromStats", () => {
  it("is monotonic in every measured input", () => {
    const base = score(baseStats());
    expect(base).toBeGreaterThan(0);
    for (const n of [0, 1, 2, 4, 8]) {
      expect(score(baseStats({ breakout_count: n + 1 }))).toBeGreaterThanOrEqual(score(baseStats({ breakout_count: n })));
    }
    for (const r of [0.005, 0.02, 0.1, 0.5, 1, 3]) {
      expect(score(baseStats({ reach_per_follower: r * 2 }))).toBeGreaterThanOrEqual(score(baseStats({ reach_per_follower: r })));
    }
    for (const e of [0.001, 0.005, 0.02, 0.08]) {
      expect(score(baseStats({ median_engagement_rate: e * 2 }))).toBeGreaterThanOrEqual(score(baseStats({ median_engagement_rate: e })));
    }
    for (const c of [0, 0.25, 0.5, 0.75]) {
      expect(score(baseStats({ consistency: c + 0.25 }))).toBeGreaterThanOrEqual(score(baseStats({ consistency: c })));
    }
    for (const p of [0.5, 1, 3, 7, 14]) {
      expect(score(baseStats({ posts_per_week: p * 2 }))).toBeGreaterThanOrEqual(score(baseStats({ posts_per_week: p })));
    }
  });

  it("never rewards a bigger audience for the same views", () => {
    const small = baseStats({ follower_count: 5000, reach_per_follower: 2000 / 5000 });
    const big = baseStats({ follower_count: 500_000, reach_per_follower: 2000 / 500_000 });
    expect(score(big)).toBeLessThan(score(small));
  });

  it("gives no grade without enough measured posts or measures", () => {
    const few = gradeFromStats(baseStats({ posts_measured: 5 }), { minSample: 8 });
    expect(few.grade).toBeNull();
    expect(few.score).toBeNull();
    expect(few.reason).toContain("we measured 5 posts");
    expect(few.dimensions).toHaveLength(5);

    const thin = gradeFromStats(
      baseStats({ usual: null, follower_count: null, reach_per_follower: null, consistency: null }),
      { minSample: 8 },
    );
    expect(thin.grade).toBeNull();
    expect(thin.reason).toContain("only 2 of the 5 measures");

    const ok = gradeFromStats(baseStats({ usual: null }), { minSample: 8 });
    expect(ok.grade).not.toBeNull();
    expect(ok.dimensions.find((d) => d.key === "standouts")?.measured).toBe(false);
  });

  it("maps scores to letters", () => {
    expect(letterFor(100)).toBe("A");
    expect(letterFor(75)).toBe("A");
    expect(letterFor(74)).toBe("B");
    expect(letterFor(55)).toBe("B");
    expect(letterFor(35)).toBe("C");
    expect(letterFor(34)).toBe("D");
    expect(letterFor(0)).toBe("D");
  });

  it("ranks a small account with breakouts above a large ordinary account", () => {
    const ordinary: GradePost[] = [];
    for (let i = 0; i < 15; i++) {
      ordinary.push(post({ daysAgo: 2 + i * 3, views: 20_000 + (i % 3) * 1000, likes: 100, cls: "unqualified", flags: { typicalForAccount: true } }));
    }
    const large = computeCreatorStats(input(ordinary, { followers: 1_000_000, followersObservedAt: NOW, baseline: { ...RELIABLE, medianViews: 21_000 } }));

    const standout: GradePost[] = [];
    for (let i = 0; i < 15; i++) {
      const breakout = i % 5 === 0;
      standout.push(post({ daysAgo: 2 + i * 3, views: breakout ? 30_000 : 1500, likes: breakout ? 900 : 30, cls: breakout ? "verified_outlier" : "discussion" }));
    }
    const small = computeCreatorStats(input(standout, { followers: 2000, followersObservedAt: NOW, baseline: { ...RELIABLE, medianViews: 1500 } }));

    const g1 = gradeFromStats(large, { minSample: 8 });
    const g2 = gradeFromStats(small, { minSample: 8 });
    expect(g1.score).not.toBeNull();
    expect(g2.score).not.toBeNull();
    expect(g2.score as number).toBeGreaterThan(g1.score as number);
    expect(large.median_views).toBeGreaterThan(small.median_views as number);
  });
});

describe("parseHandle", () => {
  it("accepts handles and profile links", () => {
    expect(parseHandle("@Name_1")).toBe("name_1");
    expect(parseHandle("  name  ")).toBe("name");
    expect(parseHandle("https://x.com/SomeOne")).toBe("someone");
    expect(parseHandle("https://twitter.com/someone/status/1234567890")).toBe("someone");
    expect(parseHandle("x.com/someone?s=20")).toBe("someone");
    expect(parseHandle("https://mobile.twitter.com/someone#top")).toBe("someone");
    expect(parseHandle("www.x.com/@someone")).toBe("someone");
  });

  it("rejects everything else", () => {
    expect(parseHandle("")).toBeNull();
    expect(parseHandle("@")).toBeNull();
    expect(parseHandle("two words")).toBeNull();
    expect(parseHandle("this_is_far_too_long")).toBeNull();
    expect(parseHandle("bad-char")).toBeNull();
    expect(parseHandle("https://example.com/someone")).toBeNull();
    expect(parseHandle("https://x.com/")).toBeNull();
    expect(parseHandle("https://x.com/home")).toBeNull();
    expect(parseHandle("x.com/i/status/1")).toBeNull();
    expect(parseHandle("some/path")).toBeNull();
    expect(parseHandle(42)).toBeNull();
    expect(parseHandle(null)).toBeNull();
    expect(parseHandle("a".repeat(400))).toBeNull();
  });

  it("builds links and escaped patterns", () => {
    expect(profileLink("someone")).toBe("https://x.com/someone");
    expect(handleLikePattern("a_b")).toBe("a\\_b");
  });
});

describe("enforceAssessment", () => {
  const evidence = [
    { alias: "P1", role: "example" as const },
    { alias: "P2", role: "emerging" as const },
    { alias: "P3", role: "discussion" as const },
  ];
  const stats = baseStats();
  const writing = statsForWriting(stats, { grade: "B", score: 60 });
  const support = { amounts: [2000, 20_000, 20], percents: [1], multipliers: [] as number[] };

  function draft(partial: Partial<GradeDraft>): GradeDraft {
    return { headline: "Short posts lead", summary: "Short posts did well [P1].", what_works: [], strengths: [], improvements: [], themes: [], recommendations: [], ...partial };
  }

  it("removes sentences that claim private data", () => {
    const result = enforceAssessment(
      draft({
        summary: "Short posts did well [P1]. Your analytics dashboard shows most impressions from search. Profile visits doubled.",
        strengths: [{ point: "Clear hooks [P1]. Earnings rose sharply.", evidence: ["P1"] }],
      }),
      { evidence, support },
    );
    expect(result.assessment).not.toBeNull();
    const a = result.assessment!;
    expect(a.summary).toBe("Short posts did well [P1].");
    expect(a.strengths[0].point).toBe("Clear hooks [P1].");
    expect(JSON.stringify(a)).not.toMatch(/analytics|profile visits|earnings/i);
    expect(result.removed).toBeGreaterThanOrEqual(3);
  });

  it("drops claims without proven or early-signal evidence and promises in advice", () => {
    const result = enforceAssessment(
      draft({
        what_works: [
          { observation: "Threads stand out.", evidence: ["P1"] },
          { observation: "Debates work.", evidence: ["P3"] },
          { observation: "Polls work.", evidence: ["P9"] },
        ],
        strengths: [{ point: "Strong replies.", evidence: [] }],
        improvements: [{ point: "This will double your reach.", evidence: ["P2"] }, { point: "Try posting more often.", evidence: ["P7"] }],
        recommendations: ["Post daily and growth is guaranteed.", "Consider testing short videos."],
      }),
      { evidence, support },
    );
    const a = result.assessment!;
    expect(a.what_works).toEqual([{ observation: "Threads stand out.", evidence: ["P1"] }]);
    expect(a.strengths).toEqual([]);
    expect(a.improvements).toEqual([{ point: "Try posting more often.", evidence: [] }]);
    expect(a.recommendations).toEqual(["Consider testing short videos."]);
  });

  it("removes unsupported figures and unknown references", () => {
    const result = enforceAssessment(
      draft({ summary: "A typical post reaches 2,000 views [P1]. One post reached 750,000 views. See also [P8]." }),
      { evidence, support: supportForReport([], stats, writing) },
    );
    expect(result.assessment!.summary).toBe("A typical post reaches 2,000 views [P1]. See also.");
  });

  it("returns null when nothing usable is left", () => {
    const result = enforceAssessment(
      draft({ headline: "Your private analytics say so.", summary: "Your analytics dashboard is clear." }),
      { evidence, support },
    );
    expect(result.assessment).toBeNull();
  });
});

describe("report limitations and the public summary", () => {
  it("always states that only public posts were read, with the sample and window", () => {
    const stats = baseStats({ follower_count: null, reach_per_follower: null, posts_without_views: 2, usual: null });
    const lines = reportLimitations({ stats, gradeReason: null, provenShown: 0, emergingShown: 0 });
    expect(lines[0]).toBe(PUBLIC_DATA_LIMITATION);
    expect(lines[1]).toContain("20 posts");
    expect(lines[1]).toContain("60 days");
    expect(lines.join(" ")).toContain("follower count was not shown");
    expect(lines.join(" ")).toContain("2 posts we read showed no view count");
    expect(lines.join(" ")).not.toMatch(/baseline|outlier|real-time|verified/i);
    // Unknown usual results are said to be unknown, never "0 comparable posts".
    expect(lines.join(" ")).toContain("usual results are not known yet");
    expect(lines.join(" ")).not.toContain("0 comparable posts");
    const limited = reportLimitations({
      stats: baseStats({ usual: { reliability: "limited", sample_size: 5, median_views: 900, window_days: 60, computed_at: NOW.toISOString() } }),
      gradeReason: null,
      provenShown: 1,
      emergingShown: 0,
    });
    expect(limited.join(" ")).toContain("rest on 5 comparable posts");
  });

  it("keeps the public summary free of anything about the requester", () => {
    const stats = baseStats();
    const graded = gradeFromStats(stats, { minSample: 8 });
    const report = CreatorReportSchema.parse({
      version: 1,
      handle: "someone",
      profile: { handle: "someone", display_name: null, bio: null, followers: 20_000, following: null, followers_observed_at: NOW.toISOString(), url: profileLink("someone") },
      grade: graded.grade,
      score: graded.score,
      grade_reason: graded.reason,
      dimensions: graded.dimensions,
      stats,
      top_posts: [],
      assessment: null,
      limitations: reportLimitations({ stats, gradeReason: graded.reason, provenShown: 0, emergingShown: 0 }),
      observed_at: NOW.toISOString(),
      generated_at: NOW.toISOString(),
    });
    expect(Object.keys(publicGradeSummary(report)).sort()).toEqual(["generated_at", "grade", "postsMeasured", "score"]);
  });
});
