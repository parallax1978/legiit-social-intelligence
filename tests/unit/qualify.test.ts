import { describe, expect, it } from "vitest";
import { DEFAULT_POLICY } from "@/lib/settings/policy";
import { computeBaseline, type BaselineInputPost } from "@/lib/intel/baseline";
import { assessPost, isProvenExample, maturity, nichePercentile, nicheScale, viewsAtPercentile, type QualifyContext } from "@/lib/intel/qualify";
import type { Baseline, Cohort, Metrics, PostFacts } from "@/lib/intel/types";

const rules = DEFAULT_POLICY.qualification;
const NOW = new Date("2026-12-10T12:00:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function metrics(partial: Partial<Metrics>): Metrics {
  return { views: null, likes: null, replies: null, reposts: null, quotes: null, bookmarks: null, ...partial };
}

function post(opts: { id?: string; ageHours: number; views: number | null; likes?: number | null; replies?: number | null; followers?: number | null; type?: PostFacts["postType"]; observations?: PostFacts["observations"] }): PostFacts {
  return {
    platformPostId: opts.id ?? "1999000000000000001",
    postedAt: new Date(NOW.getTime() - opts.ageHours * HOUR),
    observedAt: NOW,
    metrics: metrics({ views: opts.views, likes: opts.likes ?? null, replies: opts.replies ?? null }),
    postType: opts.type ?? "original",
    mediaType: "none",
    authorFollowers: opts.followers ?? null,
    observations: opts.observations,
  };
}

/** A creator's history: one post every two days with the given view counts (1% likes). */
function history(views: number[], startId = 1000): Baseline {
  const posts: BaselineInputPost[] = views.map((v, i) => ({
    platformPostId: String(1998000000000000000n + BigInt(startId + i)),
    postedAt: new Date(NOW.getTime() - (i + 2) * 2 * DAY),
    observedAt: NOW,
    postType: "original",
    metrics: metrics({ views: v, likes: Math.round(v * 0.01), replies: Math.round(v * 0.002) }),
  }));
  return computeBaseline(posts, { now: NOW, windowDays: rules.baselineWindowDays, minAgeHours: rules.baselineMinAgeHours, minSample: rules.baselineMinSample });
}

function ctx(partial: Partial<QualifyContext> = {}): QualifyContext {
  return { baseline: null, cohort: null, rules, now: NOW, ...partial };
}

describe("the owner's examples", () => {
  it("300 → 30,000 views from a small account is a breakout", () => {
    const baseline = history([250, 280, 300, 310, 290, 330, 270, 300, 320, 305]);
    const a = assessPost(post({ ageHours: 72, views: 30_000, likes: 600, followers: 900 }), ctx({ baseline }));
    expect(a.classification).toBe("verified_outlier");
    expect(a.facts.outlierRatio).toBeGreaterThan(90);
    expect(a.flags.exceptional).toBe(true);
    expect(a.score).toBeGreaterThanOrEqual(80);
    expect(a.summary).toMatch(/30K views — 100× this creator's usual/);
    expect(isProvenExample(a)).toBe(true);
  });

  it("a major influencer's usual 50,000 views is not presented as a breakout or a proven example", () => {
    const baseline = history([48_000, 52_000, 50_000, 47_000, 55_000, 51_000, 49_000, 53_000, 50_500, 46_000]);
    const a = assessPost(post({ ageHours: 72, views: 50_000, likes: 700, followers: 2_000_000 }), ctx({ baseline }));
    expect(a.classification).toBe("high_performer");
    expect(a.flags.typicalForAccount).toBe(true);
    expect(isProvenExample(a)).toBe(false);
    expect(a.score).toBeLessThan(55);
    expect(a.summary).toMatch(/Normal for this account/);
  });

  it("an influencer without a baseline is flagged as unverified and ranked below ordinary high performers", () => {
    const big = assessPost(post({ ageHours: 72, views: 50_000, likes: 700, followers: 2_000_000 }), ctx());
    const unknownSize = assessPost(post({ ageHours: 72, views: 50_000, likes: 700, followers: 20_000 }), ctx());
    expect(big.classification).toBe("high_performer");
    expect(big.flags.largeAccountUnverified).toBe(true);
    expect(isProvenExample(big)).toBe(false);
    expect(big.score).toBeLessThan(unknownSize.score);
    expect(isProvenExample(unknownSize)).toBe(true);
  });

  it("1 → 11 views is a big multiple with negligible reach: never a success", () => {
    const baseline = history([1, 1, 2, 1, 1, 0, 1, 2, 1, 1, 1, 3]);
    const a = assessPost(post({ ageHours: 72, views: 11, likes: 0, followers: 40 }), ctx({ baseline }));
    expect(a.classification).toBe("unqualified");
    expect(a.facts.outlierRatio).toBeGreaterThanOrEqual(10);
    expect(a.reasons).toContain("below_reach_floor");
    expect(isProvenExample(a)).toBe(false);
    expect(a.score).toBeLessThan(10);
  });

  it.each([11, 78])("a %i-view post is never classed as successful, with or without engagement", (views) => {
    for (const likes of [0, 2, 9]) {
      for (const followers of [null, 12, 300, 50_000]) {
        const a = assessPost(post({ ageHours: 30, views, likes, followers }), ctx());
        expect(["unqualified", "discussion"]).toContain(a.classification);
        expect(isProvenExample(a)).toBe(false);
        expect(a.score).toBeLessThan(40);
      }
    }
  });
});

describe("breakouts need real comparative evidence", () => {
  it("does not verify a breakout on a thin history; flags it for a baseline check instead", () => {
    const thin = history([300, 280, 320, 310, 290]); // 5 posts: limited
    const a = assessPost(post({ ageHours: 72, views: 6_000, likes: 90, followers: 800 }), ctx({ baseline: thin }));
    expect(thin.reliability).toBe("limited");
    expect(a.classification).toBe("emerging");
    expect(a.reasons).toContain("emerging_unverified_breakout");
    expect(a.flags.needsBaseline).toBe(true);
    expect(a.summary).toMatch(/based on only 5 earlier posts/);
  });

  it("never labels a breakout with no baseline at all", () => {
    const a = assessPost(post({ ageHours: 72, views: 900_000, likes: 20_000, followers: 3_000 }), ctx());
    expect(a.classification).toBe("high_performer");
    expect(a.facts.outlierRatio).toBeNull();
    expect(a.flags.needsBaseline).toBe(true);
  });

  it("excludes the evaluated post from its own baseline", () => {
    const id = "1998000000000001000";
    const baseline = history([30_000, 300, 310, 290, 305, 295, 300, 320, 280, 315]); // first entry carries `id`
    expect(baseline.sample[0].id).toBe(id);
    const a = assessPost(post({ id, ageHours: 96, views: 30_000, likes: 500, followers: 700 }), ctx({ baseline }));
    expect(a.facts.baselineSample).toBe(9);
    expect(a.facts.baselineMedianViews).toBe(300);
    expect(a.classification).toBe("verified_outlier");
  });

  it("is stricter for creators whose results swing widely", () => {
    const steady = history([1000, 1050, 950, 1000, 1020, 980, 1010, 990, 1000, 1005]);
    const volatile = history([200, 5000, 400, 9000, 1000, 300, 7000, 1000, 600, 12_000]);
    const p = post({ ageHours: 72, views: 4_000, likes: 60, followers: 5_000 });
    const s = assessPost(p, ctx({ baseline: steady }));
    const v = assessPost(p, ctx({ baseline: volatile }));
    expect(s.classification).toBe("verified_outlier");
    expect(v.classification).not.toBe("verified_outlier");
    expect(v.facts.outlierZ).toBeLessThan(rules.outlierMinZ);
  });

  it("does not compare a post with a baseline from a different period", () => {
    const baseline = history([300, 310, 290, 305, 295, 300, 320, 280, 315, 300]);
    const old = { ...post({ ageHours: 24 * 400, views: 30_000, likes: 500 }) };
    const a = assessPost(old, ctx({ baseline }));
    expect(a.classification).not.toBe("verified_outlier");
    expect(a.reasons).toContain("baseline_not_contemporary");
  });

  it("withholds the breakout label when reach comes with almost no interaction", () => {
    const baseline = history([3000, 3100, 2900, 3050, 2950, 3000, 3200, 2800, 3150, 3000]); // ~1.2% interaction rate
    const a = assessPost(post({ ageHours: 72, views: 300_000, likes: 30, replies: 5, followers: 4_000 }), ctx({ baseline }));
    expect(a.flags.weakEngagement).toBe(true);
    expect(a.classification).toBe("high_performer");
    expect(a.reasons).toContain("breakout_withheld_weak_engagement");
    expect(isProvenExample(a)).toBe(false);
  });
});

describe("absolute performance adapts to the niche", () => {
  const smallNiche: Cohort = { n: 200, views: { p25: 150, p50: 400, p75: 1_100, p90: 3_000 } };
  const hugeNiche: Cohort = { n: 400, views: { p25: 8_000, p50: 30_000, p75: 120_000, p90: 600_000 } };

  it("uses the general prior when the niche is new, then leans on measured data", () => {
    expect(nicheScale(null, rules).source).toBe("prior");
    expect(nicheScale({ n: 10, views: smallNiche.views }, rules).source).toBe("blended");
    const s = nicheScale(smallNiche, rules);
    expect(s.source).toBe("topic");
    expect(s.p50).toBeLessThan(rules.prior.p50);
    expect(s.p50).toBeGreaterThan(smallNiche.views.p50);
  });

  it("percentile and its inverse agree", () => {
    const s = nicheScale(null, rules);
    for (const q of [0.1, 0.25, 0.5, 0.75, 0.9, 0.97]) {
      expect(nichePercentile(viewsAtPercentile(s, q), s)).toBeCloseTo(q, 3);
    }
    expect(nichePercentile(0, s)).toBe(0);
    expect(nichePercentile(1e9, s)).toBeLessThan(1);
  });

  it("the same view count means different things in a small and a huge niche", () => {
    const p = post({ ageHours: 72, views: 9_000, likes: 120, followers: 15_000 });
    const small = assessPost(p, ctx({ cohort: smallNiche }));
    const huge = assessPost(p, ctx({ cohort: hugeNiche }));
    expect(small.classification).toBe("high_performer");
    expect(huge.classification).toBe("discussion");
    expect(huge.facts.reachFloor).toBeGreaterThan(small.facts.reachFloor);
  });

  it("very large reach always counts as strong, however big the niche", () => {
    const a = assessPost(post({ ageHours: 72, views: 150_000, likes: 2_000, followers: 30_000 }), ctx({ cohort: { n: 500, views: { p25: 50_000, p50: 200_000, p75: 900_000, p90: 4_000_000 } } }));
    expect(a.classification).toBe("high_performer");
  });

  it("only claims a share of the subject when the subject has been measured", () => {
    const p = post({ ageHours: 72, views: 40_000, likes: 500, followers: 15_000 });
    expect(assessPost(p, ctx()).summary).toMatch(/strong reach/);
    expect(assessPost(p, ctx({ cohort: smallNiche })).summary).toMatch(/of the posts we have measured on this subject/);
  });
});

describe("emerging signals", () => {
  it("a young post on track for strong reach is an early signal, not yet proof", () => {
    const a = assessPost(post({ ageHours: 4, views: 4_500, likes: 80, followers: 30_000 }), ctx());
    expect(a.classification).toBe("emerging");
    expect(a.reasons).toContain("emerging_on_track");
    expect(a.flags.stillGrowing).toBe(true);
    expect(isProvenExample(a)).toBe(false);
  });

  it("a young small-account post that travels beyond its following is an early signal", () => {
    const a = assessPost(post({ ageHours: 20, views: 2_400, likes: 40, followers: 600 }), ctx());
    expect(a.classification).toBe("emerging");
    expect(a.reasons).toContain("emerging_follower_reach");
    expect(a.summary).toMatch(/4× the account's 600 followers/);
  });

  it("a young post with tiny reach is not an early signal, whatever the multiple", () => {
    const a = assessPost(post({ ageHours: 3, views: 90, likes: 4, followers: 20 }), ctx());
    expect(a.classification).toBe("discussion");
  });

  it("a young post already far above the creator's usual is a breakout in progress", () => {
    const baseline = history([200, 220, 180, 210, 190, 205, 195, 200, 215, 185]);
    const a = assessPost(post({ ageHours: 5, views: 800, likes: 30, followers: 2_000 }), ctx({ baseline }));
    expect(a.classification).toBe("emerging");
    expect(a.reasons).toContain("emerging_breakout_in_progress");
  });

  it("an older small-account post that far out-reached its following is flagged as promising, unverified", () => {
    const a = assessPost(post({ ageHours: 120, views: 5_000, likes: 70, followers: 300 }), ctx());
    expect(a.classification).toBe("emerging");
    expect(a.reasons).toContain("emerging_settled_follower_reach");
    expect(a.summary).toMatch(/No posting history to compare against yet/);
  });

  it("measured momentum needs two real observations", () => {
    const single = assessPost(post({ ageHours: 60, views: 3_000, likes: 30, followers: 50_000 }), ctx());
    expect(single.facts.observedVelocity).toBeNull();
    expect(single.facts.averageVelocity).toBeCloseTo(50, 0);
    expect(single.classification).toBe("discussion");

    const twice = assessPost(
      post({
        ageHours: 60,
        views: 3_000,
        likes: 30,
        followers: 50_000,
        observations: [{ observedAt: new Date(NOW.getTime() - 6 * HOUR), ...metrics({ views: 1_800 }) }],
      }),
      ctx(),
    );
    expect(twice.facts.observedVelocity).toBeCloseTo(200, 0);
    expect(twice.facts.acceleration).toBeNull();
    expect(twice.classification).toBe("emerging");
    expect(twice.reasons).toContain("emerging_measured");
    expect(twice.summary).toMatch(/Gaining about 200 views an hour between our last two checks/);
  });

  it("acceleration needs three observations, and falling view counts are treated as inconsistent", () => {
    const three = assessPost(
      post({
        ageHours: 30,
        views: 5_000,
        observations: [
          { observedAt: new Date(NOW.getTime() - 8 * HOUR), ...metrics({ views: 3_000 }) },
          { observedAt: new Date(NOW.getTime() - 4 * HOUR), ...metrics({ views: 3_400 }) },
        ],
      }),
      ctx(),
    );
    expect(three.facts.observedVelocity).toBeCloseTo(400, 0);
    expect(three.facts.acceleration).toBeCloseTo(75, 0); // (400 − 100) views/h over 4h between interval midpoints

    const falling = assessPost(
      post({ ageHours: 30, views: 5_000, observations: [{ observedAt: new Date(NOW.getTime() - 4 * HOUR), ...metrics({ views: 9_000 }) }] }),
      ctx(),
    );
    expect(falling.facts.observedVelocity).toBeNull();
    expect(falling.reasons).toContain("inconsistent_observations");
  });
});

describe("unknown is never zero", () => {
  it("without a view count nothing is claimed about reach", () => {
    const a = assessPost(post({ ageHours: 72, views: null, likes: 14, followers: 900 }), ctx());
    expect(a.flags.viewsUnavailable).toBe(true);
    expect(a.facts.nichePercentile).toBeNull();
    expect(a.facts.engagementRate).toBeNull();
    expect(a.classification).toBe("discussion");
    expect(a.summary).toMatch(/view count not available/);
  });

  it("strong interaction can stand in for missing views, but never as a breakout", () => {
    const baseline = history([300, 310, 290, 305, 295, 300, 320, 280, 315, 300]);
    const a = assessPost(post({ ageHours: 72, views: null, likes: 4_000, replies: 300, followers: 900 }), ctx({ baseline }));
    expect(a.classification).toBe("high_performer");
    expect(a.reasons).toContain("engagement_proxy");
    expect(a.score).toBeLessThanOrEqual(60);
  });

  it("no metrics at all is unqualified", () => {
    const a = assessPost(post({ ageHours: 72, views: null }), ctx());
    expect(a.classification).toBe("unqualified");
    expect(a.reasons).toContain("no_metrics");
    expect(a.summary).toBe("No reliable performance numbers.");
  });

  it("unknown followers do not produce a follower-relative number", () => {
    const a = assessPost(post({ ageHours: 72, views: 20_000, likes: 300, followers: null }), ctx());
    expect(a.facts.followerReach).toBeNull();
    expect(a.flags.largeAccountUnverified).toBe(false);
    expect(a.flags.smallAccount).toBe(false);
  });
});

describe("ordering", () => {
  it("classes dominate the score", () => {
    const baseline = history([300, 310, 290, 305, 295, 300, 320, 280, 315, 300]);
    const outlier = assessPost(post({ ageHours: 72, views: 4_000, likes: 80, followers: 900 }), ctx({ baseline }));
    const high = assessPost(post({ ageHours: 72, views: 20_000, likes: 300, followers: 30_000 }), ctx());
    const emerging = assessPost(post({ ageHours: 4, views: 4_500, likes: 80, followers: 30_000 }), ctx());
    const discussion = assessPost(post({ ageHours: 72, views: 1_500, likes: 12, followers: 30_000 }), ctx());
    const low = assessPost(post({ ageHours: 72, views: 40, likes: 0, followers: 30_000 }), ctx());
    expect(outlier.classification).toBe("verified_outlier");
    expect(high.classification).toBe("high_performer");
    expect(emerging.classification).toBe("emerging");
    expect(discussion.classification).toBe("discussion");
    expect(low.classification).toBe("unqualified");
    expect(outlier.score).toBeGreaterThan(high.score);
    expect(high.score).toBeGreaterThan(emerging.score);
    expect(emerging.score).toBeGreaterThan(discussion.score);
    expect(discussion.score).toBeGreaterThan(low.score);
  });

  it("maturity rises with age and is bounded", () => {
    expect(maturity(0)).toBe(0.15);
    expect(maturity(24)).toBeGreaterThan(0.8);
    expect(maturity(500)).toBeCloseTo(1, 5);
    expect(maturity(null)).toBe(1);
  });

  it("never throws on hostile numbers", () => {
    const weird: PostFacts = {
      platformPostId: "1999000000000000009",
      postedAt: new Date(NOW.getTime() + DAY), // "published" after it was observed
      observedAt: NOW,
      metrics: { views: Number.NaN, likes: -5, replies: Infinity, reposts: null, quotes: null, bookmarks: null },
      postType: "unknown",
      mediaType: "unknown",
      authorFollowers: -1,
    };
    const a = assessPost(weird, ctx());
    expect(a.classification).toBe("unqualified");
    expect(a.facts.ageHours).toBeNull();
  });
});

describe("proven examples need an observed view count", () => {
  it("never treats a high performer without a view count as a proven example", () => {
    expect(isProvenExample({ classification: "high_performer", flags: { viewsUnavailable: true } as never })).toBe(false);
    expect(isProvenExample({ classification: "high_performer", flags: { viewsUnavailable: false } as never })).toBe(true);
  });
});
