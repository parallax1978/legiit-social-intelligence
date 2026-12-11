import { describe, expect, it } from "vitest";
import { applyPolicyPatch, DEFAULT_POLICY, PolicySchema, PRESETS, resolvePolicy } from "@/lib/settings/policy";
import { baselineExcluding, computeBaseline, type BaselineInputPost } from "@/lib/intel/baseline";
import { independentCreators, rankEvidence, tallyEvidence, type Rankable } from "@/lib/intel/select";
import type { AssessmentFlags, Classification, Metrics } from "@/lib/intel/types";

const NOW = new Date("2026-12-10T12:00:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function m(views: number | null, likes: number | null = null): Metrics {
  return { views, likes, replies: null, reposts: null, quotes: null, bookmarks: null };
}

function p(id: number, ageDays: number, views: number | null, type: BaselineInputPost["postType"] = "original", observedAgo = 0): BaselineInputPost {
  return { platformPostId: `19980000000000000${id}`, postedAt: new Date(NOW.getTime() - ageDays * DAY), observedAt: new Date(NOW.getTime() - observedAgo), postType: type, metrics: m(views, views === null ? 4 : Math.round(views / 100)) };
}

const opts = { now: NOW, windowDays: 60, minAgeHours: 24, minSample: 8 };

describe("account baselines", () => {
  it("uses only comparable, settled, recent posts", () => {
    const b = computeBaseline(
      [
        p(10, 3, 1000),
        p(11, 5, 1200),
        p(12, 7, 800),
        p(13, 0.5, 50_000), // too young: numbers not settled
        p(14, 4, 90_000, "reply"), // replies behave differently
        p(15, 6, 70_000, "repost"), // someone else's post
        p(16, 90, 60_000), // outside the window
        p(10, 3, 999_999), // duplicate id
      ],
      opts,
    );
    expect(b.sampleSize).toBe(3);
    expect(b.medianViews).toBe(1000);
    expect(b.reliability).toBe("insufficient");
  });

  it("grades reliability by how much history there is", () => {
    const make = (n: number) => computeBaseline(Array.from({ length: n }, (_, i) => p(100 + i, 2 + i, 1000 + i)), opts);
    expect(make(3).reliability).toBe("insufficient");
    expect(make(4).reliability).toBe("limited");
    expect(make(7).reliability).toBe("limited");
    expect(make(8).reliability).toBe("reliable");
  });

  it("does not let posts without a view count count toward reliability", () => {
    const b = computeBaseline(Array.from({ length: 10 }, (_, i) => p(200 + i, 2 + i, i < 3 ? 1000 : null)), opts);
    expect(b.sampleSize).toBe(10);
    expect(b.reliability).toBe("insufficient");
    expect(b.medianViews).toBe(1000);
  });

  it("recomputes everything when a post is excluded", () => {
    const b = computeBaseline([...Array.from({ length: 8 }, (_, i) => p(300 + i, 2 + i, 1000)), p(399, 2, 500_000)], opts);
    expect(b.reliability).toBe("reliable");
    const without = baselineExcluding(b, "19980000000000000399", 8);
    expect(without.sampleSize).toBe(8);
    expect(without.medianViews).toBe(1000);
    expect(without.p75Views).toBe(1000);
    const unchanged = baselineExcluding(b, "does-not-exist", 8);
    expect(unchanged).toBe(b);
  });

  it("reports posting frequency only with enough posts", () => {
    expect(computeBaseline([p(1, 2, 10), p(2, 4, 10)], opts).postsPerWeek).toBeNull();
    const weekly = computeBaseline([p(1, 2, 10), p(2, 9, 10), p(3, 16, 10), p(4, 23, 10)], opts);
    expect(weekly.postsPerWeek).toBeCloseTo(4 / 3, 1);
  });
});

const baseFlags: AssessmentFlags = {
  viewsUnavailable: false,
  typicalForAccount: false,
  largeAccountUnverified: false,
  stillGrowing: false,
  exceptional: false,
  smallAccount: false,
  belowAccountUsual: false,
  weakEngagement: false,
  needsBaseline: false,
};

function item(id: string, creator: string, classification: Classification, score: number, relevance: number | null = 0.9, flags: Partial<AssessmentFlags> = {}): Rankable {
  return { id, creatorKey: creator, relevance, assessment: { classification, score, flags: { ...baseFlags, ...flags } } };
}

describe("choosing what to feature", () => {
  const items = [
    item("a1", "bigname", "high_performer", 70),
    item("a2", "bigname", "high_performer", 69),
    item("a3", "bigname", "high_performer", 68),
    item("b1", "newcomer", "verified_outlier", 88),
    item("c1", "other", "high_performer", 60),
    item("d1", "voice", "discussion", 20),
    item("e1", "typical", "high_performer", 45, 0.9, { typicalForAccount: true }),
  ];

  it("no single creator dominates", () => {
    const ranked = rankEvidence(items, { maxPerCreator: 2 });
    expect(ranked.map((i) => i.id)).toEqual(["b1", "a1", "a2", "c1", "e1", "d1"]);
    expect(ranked.filter((i) => i.creatorKey === "bigname")).toHaveLength(2);
  });

  it("proven-only excludes ordinary discussion and big accounts' ordinary results", () => {
    const ranked = rankEvidence(items, { maxPerCreator: 1, provenOnly: true });
    expect(ranked.map((i) => i.id)).toEqual(["b1", "a1", "c1"]);
    expect(independentCreators(ranked)).toBe(3);
  });

  it("relevance weighs in", () => {
    const ranked = rankEvidence([item("x", "one", "high_performer", 70, 0.6), item("y", "two", "high_performer", 64, 1)], { maxPerCreator: 2 });
    expect(ranked[0].id).toBe("y");
  });

  it("tallies evidence by class", () => {
    const t = tallyEvidence([...items, item("f1", "thin", "emerging", 50, 0.8, { needsBaseline: true })]);
    expect(t.byClass).toEqual({ verified_outlier: 1, high_performer: 5, emerging: 1, discussion: 1, unqualified: 0 });
    expect(t.proven).toBe(5);
    expect(t.provenCreators).toBe(3);
    expect(t.awaitingBaseline).toBe(1);
  });
});

describe("operator policy", () => {
  it("every preset is a complete, valid policy", () => {
    for (const preset of Object.values(PRESETS)) expect(PolicySchema.safeParse(preset).success).toBe(true);
  });

  it("fills in anything the stored document does not set", () => {
    const policy = resolvePolicy({ usage: { researchPerDay: 3 }, unknownKey: true });
    expect(policy.usage.researchPerDay).toBe(3);
    expect(policy.usage.followUpsPerDay).toBe(DEFAULT_POLICY.usage.followUpsPerDay);
    expect(policy.qualification).toEqual(DEFAULT_POLICY.qualification);
    expect("unknownKey" in policy).toBe(false);
  });

  it("repairs an invalid stored value without discarding the valid ones", () => {
    const policy = resolvePolicy({ qualification: { minMeaningfulViews: -40, outlierMinRatio: 4 }, models: { search: "" } });
    expect(policy.qualification.minMeaningfulViews).toBe(DEFAULT_POLICY.qualification.minMeaningfulViews);
    expect(policy.qualification.outlierMinRatio).toBe(4);
    expect(policy.models.search).toBe(DEFAULT_POLICY.models.search);
  });

  it("survives garbage", () => {
    expect(resolvePolicy(null)).toEqual(DEFAULT_POLICY);
    expect(resolvePolicy("nope")).toEqual(DEFAULT_POLICY);
    expect(resolvePolicy([1, 2, 3])).toEqual(DEFAULT_POLICY);
  });

  it("rejects an invalid operator edit", () => {
    expect(() => applyPolicyPatch(DEFAULT_POLICY, { qualification: { outlierMinRatio: 0.2 } })).toThrow();
    const next = applyPolicyPatch(DEFAULT_POLICY, { pauses: { allPaidBackground: true } });
    expect(next.pauses.allPaidBackground).toBe(true);
    expect(next.pauses.allBackground).toBe(false);
  });
});
