import { describe, expect, it } from "vitest";
import type { LibraryPost } from "@/lib/corpus/types";
import type { Assessment, AssessmentFacts, AssessmentFlags, Classification, Metrics } from "@/lib/intel/types";
import { classifyTrend } from "@/lib/intel/trend";
import { emptySupport, supportFromEvidence } from "@/lib/research/figures";
import { toEvidenceItems, type EvidenceRow } from "@/lib/research/evidence";
import type { EvidenceItem } from "@/lib/research/types";
import { DEFAULT_POLICY, type Policy } from "@/lib/settings/policy";
import {
  SUMMARY_MAX,
  TITLE_MAX,
  allOlderThanHalfWindow,
  applyWording,
  assembleDraft,
  audienceLevel,
  chooseCited,
  clipText,
  creatorLevel,
  creatorsGate,
  debatesGate,
  debatesPool,
  draftProblem,
  findingScore,
  guardText,
  guardTitle,
  keepKnownReferences,
  makeGuard,
  momentumFinding,
  momentumGate,
  momentumPool,
  opportunitiesGate,
  patternLevel,
  patternsGate,
  patternsPool,
  retargetReference,
  selectCreators,
  selectStandouts,
  standoutLevel,
  standoutsGate,
  stripReferences,
  voicesGate,
  voicesPool,
} from "@/lib/agents/lenses/shared";
import { themeVerdict, trendPost } from "@/lib/agents/lenses/momentum";
import { cleanPositions, debateSummary } from "@/lib/agents/lenses/debates";
import { creatorStats, creatorTitle } from "@/lib/agents/lenses/creators";
import { passesOriginality, findingsDigest } from "@/lib/agents/lenses/opportunities";
import { cleanRelatedSubjects, sweepQuality } from "@/lib/agents/sweep";

const NOW = new Date("2026-12-10T12:00:00Z");
const HOUR = 3_600_000;
const TOPIC = { name: "Local SEO", description: "Search visibility for local businesses" };

const NO_FLAGS: AssessmentFlags = {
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

const NO_FACTS: AssessmentFacts = {
  ageHours: 24,
  engagement: 100,
  engagementRate: 0.02,
  followerReach: null,
  baselineMedianViews: null,
  baselineSample: null,
  baselineReliability: null,
  outlierRatio: null,
  outlierZ: null,
  averageVelocity: null,
  observedVelocity: null,
  acceleration: null,
  nichePercentile: 0.8,
  reachFloor: 1000,
  nicheSource: "prior",
};

type RowSpec = {
  id: string;
  creator: string;
  cls: Classification;
  score?: number;
  flags?: Partial<AssessmentFlags>;
  facts?: Partial<AssessmentFacts>;
  followers?: number | null;
  hoursAgo?: number;
  metrics?: Partial<Metrics>;
  relevance?: number;
  text?: string;
};

let low = 1000;
function row(spec: RowSpec): EvidenceRow {
  low++;
  const assessment: Assessment = {
    version: 1,
    classification: spec.cls,
    score: spec.score ?? 60,
    facts: { ...NO_FACTS, ...spec.facts },
    flags: { ...NO_FLAGS, ...spec.flags },
    reasons: [],
    summary: "5,000 views — strong reach.",
  };
  const metrics: Metrics = { views: 5000, likes: 50, replies: 0, reposts: 0, quotes: 0, bookmarks: 0, ...spec.metrics };
  const post: LibraryPost & { assessment: Assessment; classification: Classification } = {
    id: spec.id,
    platform: "x",
    platformPostId: `19000000000000${low}`,
    url: `https://x.com/${spec.creator}/status/19000000000000${low}`,
    creatorId: `creator-${spec.creator}`,
    handle: spec.creator,
    displayName: null,
    followers: spec.followers ?? null,
    text: spec.text ?? `Post ${spec.id} about local SEO`,
    lang: "en",
    postedAt: new Date(NOW.getTime() - (spec.hoursAgo ?? 24) * HOUR),
    postType: "original",
    mediaType: "none",
    metrics,
    observedAt: NOW,
    observationCount: 1,
    evidence: "provider_reported",
    classification: spec.cls,
    assessment,
    assessedAt: NOW,
    score: assessment.score,
    firstSeenAt: NOW,
  };
  return { id: spec.id, creatorKey: post.creatorId, assessment, relevance: spec.relevance ?? 0.9, post, judged: null };
}

function policyWith(patch: Partial<Policy["sources"]>): Policy {
  return { ...DEFAULT_POLICY, sources: { ...DEFAULT_POLICY.sources, ...patch } };
}

function item(over: Partial<EvidenceItem> & { alias: string; handle: string }): EvidenceItem {
  const base = toEvidenceItems([row({ id: `p-${over.alias}`, creator: over.handle, cls: "high_performer" })])[0];
  return { ...base, ...over };
}

/* ------------------------------------------------------------------------------------------------ */

describe("finding score", () => {
  it("is the mean of the top three evidence scores plus the creator and level bonuses", () => {
    expect(findingScore({ evidenceScores: [80, 60, 40, 10], creators: 1, level: "signal", allOld: false })).toBe(60);
    // +3 per creator beyond the first
    expect(findingScore({ evidenceScores: [80, 60, 40], creators: 3, level: "signal", allOld: false })).toBe(66);
    // the creator bonus stops at 15
    expect(findingScore({ evidenceScores: [50], creators: 20, level: "signal", allOld: false })).toBe(65);
    // +10 demonstrated, -15 stale
    expect(findingScore({ evidenceScores: [50], creators: 1, level: "demonstrated", allOld: false })).toBe(60);
    expect(findingScore({ evidenceScores: [50], creators: 1, level: "signal", allOld: true })).toBe(35);
  });

  it("stays within 0–100", () => {
    expect(findingScore({ evidenceScores: [99, 98, 97], creators: 9, level: "demonstrated", allOld: false })).toBe(100);
    expect(findingScore({ evidenceScores: [5], creators: 1, level: "signal", allOld: true })).toBe(0);
    expect(findingScore({ evidenceScores: [], creators: 0, level: "signal", allOld: false })).toBe(0);
  });

  it("counts evidence as stale only when every post is older than half the window", () => {
    const old = { posted_at: new Date(NOW.getTime() - 4 * 24 * HOUR).toISOString() };
    const fresh = { posted_at: new Date(NOW.getTime() - 1 * 24 * HOUR).toISOString() };
    expect(allOlderThanHalfWindow([old], NOW, 7)).toBe(true);
    expect(allOlderThanHalfWindow([old, fresh], NOW, 7)).toBe(false);
    expect(allOlderThanHalfWindow([], NOW, 7)).toBe(false);
  });
});

describe("evidence levels", () => {
  it("standouts: a Breakout on a reliable baseline or a confirmed post is demonstrated", () => {
    const breakout = item({ alias: "P1", handle: "a", classification: "verified_outlier", role: "example" });
    breakout.facts = { ...breakout.facts, baseline_reliability: "reliable" };
    expect(standoutLevel(breakout)).toBe("demonstrated");
    expect(standoutLevel({ ...breakout, facts: { ...breakout.facts, baseline_reliability: "limited" } })).toBe("signal");
    const performer = item({ alias: "P2", handle: "b", classification: "high_performer", role: "example" });
    expect(standoutLevel(performer)).toBe("signal");
    expect(standoutLevel({ ...performer, evidence_kind: "corroborated" })).toBe("demonstrated");
    expect(standoutLevel({ ...performer, role: "discussion", evidence_kind: "corroborated" })).toBe("signal");
  });

  it("momentum: isolated themes are dropped, signals are emerging subjects, measured growth is a trend", () => {
    expect(momentumFinding({ status: "isolated" })).toBeNull();
    expect(momentumFinding({ status: "emerging_signal" })).toEqual({ kind: "emerging_topic", level: "signal" });
    expect(momentumFinding({ status: "demonstrated_growth" })).toEqual({ kind: "trend", level: "demonstrated" });
  });

  it("momentum: a theme from one creator never becomes a finding", () => {
    const one = ["P1", "P2", "P3"].map((alias) => item({ alias, handle: "solo", classification: "emerging", role: "emerging" }));
    const verdict = classifyTrend({ posts: one.map(trendPost), now: NOW, rules: { signalMinCreators: 2, trendMinCreators: 5 } });
    expect(momentumFinding(verdict)).toBeNull();
    const two = [item({ alias: "P1", handle: "a" }), item({ alias: "P2", handle: "b" })];
    expect(momentumFinding(classifyTrend({ posts: two.map(trendPost), now: NOW, rules: { signalMinCreators: 2, trendMinCreators: 5 } }))?.kind).toBe("emerging_topic");
  });

  it("momentum: growth needs real observations — velocity is read only when observed", () => {
    const gaining = ["a", "b", "c", "d", "e"].map((h, i) => {
      const it = item({ alias: `P${i + 1}`, handle: h, observed_at: new Date(NOW.getTime() - HOUR).toISOString() });
      it.facts = { ...it.facts, observed_velocity: 300 };
      return it;
    });
    const verdict = classifyTrend({ posts: gaining.map(trendPost), now: NOW, rules: { signalMinCreators: 2, trendMinCreators: 5 } });
    expect(momentumFinding(verdict)?.kind).toBe("trend");
    const unmeasured = gaining.map((g) => ({ ...g, facts: { ...g.facts, observed_velocity: null } }));
    const plain = classifyTrend({ posts: unmeasured.map(trendPost), now: NOW, rules: { signalMinCreators: 2, trendMinCreators: 5 } });
    expect(momentumFinding(plain)?.kind).toBe("emerging_topic");
  });

  it("momentum: the verdict, its basis and the growth comparison rest on the evidence frozen into the finding", () => {
    // The model cites twelve creators; a finding freezes at most eight of them.
    const many = Array.from({ length: 12 }, (_, i) => item({ alias: `P${i + 1}`, handle: `c${i}`, classification: "emerging", role: "emerging" }));
    const cited = chooseCited(many, many.map((m) => m.alias));
    expect(cited).toHaveLength(8);
    const rules = { signalMinCreators: 2, trendMinCreators: 3 };
    // An earlier look stored eight creators (also from frozen evidence): nothing has grown.
    const prior = { at: new Date(NOW.getTime() - 48 * HOUR), creators: 8 };
    const verdict = themeVerdict(cited, NOW, rules, prior);
    expect(verdict.independentCreators).toBe(8);
    expect(verdict.basis.startsWith("8 independent creators")).toBe(true);
    expect(verdict.status).toBe("emerging_signal");
    // Real growth against the earlier look still shows.
    expect(themeVerdict(cited, NOW, rules, { at: prior.at, creators: 4 }).status).toBe("demonstrated_growth");
  });

  it("patterns need patternMinCreators creators; one more creator and four proven posts make them demonstrated", () => {
    expect(patternLevel(1, 6, DEFAULT_POLICY)).toBeNull();
    expect(patternLevel(2, 6, DEFAULT_POLICY)).toBe("signal");
    expect(patternLevel(3, 3, DEFAULT_POLICY)).toBe("signal");
    expect(patternLevel(3, 4, DEFAULT_POLICY)).toBe("demonstrated");
    const strict = policyWith({ patternMinCreators: 3 });
    expect(patternLevel(2, 6, strict)).toBeNull();
    expect(patternLevel(4, 4, strict)).toBe("demonstrated");
  });

  it("audience and debates need four accounts, creators two reliable breakouts, to be demonstrated", () => {
    expect(audienceLevel(3)).toBe("signal");
    expect(audienceLevel(4)).toBe("demonstrated");
    expect(creatorLevel(1)).toBe("signal");
    expect(creatorLevel(2)).toBe("demonstrated");
  });
});

describe("standout selection", () => {
  it("takes proven posts only, at most two per creator and six in all, strongest first", () => {
    const rows = [
      ...[90, 85, 80].map((score, i) => row({ id: `a${i}`, creator: "alpha", cls: "high_performer", score })),
      ...[70, 65].map((score, i) => row({ id: `b${i}`, creator: "beta", cls: "verified_outlier", score })),
      ...[60, 59, 58, 57].map((score, i) => row({ id: `c${i}`, creator: `c${i}`, cls: "high_performer", score })),
      row({ id: "d", creator: "delta", cls: "discussion", score: 99 }),
      row({ id: "e", creator: "echo", cls: "emerging", score: 98 }),
    ];
    const chosen = selectStandouts(rows);
    expect(chosen.map((r) => r.id)).toEqual(["a0", "a1", "b0", "b1", "c0", "c1"]);
    expect(chosen.filter((r) => r.post.handle === "alpha")).toHaveLength(2);
    expect(standoutsGate(chosen).ok).toBe(true);
  });

  it("skips posts that are normal for their account or from large accounts not yet compared", () => {
    const typical = row({ id: "t", creator: "big", cls: "high_performer", score: 95, flags: { typicalForAccount: true }, facts: { nichePercentile: 0.99 } });
    const unverified = row({ id: "u", creator: "huge", cls: "high_performer", score: 94, followers: 900_000, flags: { largeAccountUnverified: true } });
    const weak = row({ id: "w", creator: "bought", cls: "high_performer", score: 93, flags: { weakEngagement: true } });
    expect(selectStandouts([typical, unverified, weak])).toHaveLength(0);
    expect(standoutsGate([])).toEqual({ ok: false, note: expect.any(String) });
  });
});

describe("creator selection", () => {
  const policy = DEFAULT_POLICY;

  it("selects a creator with one Breakout, or with two strong posts", () => {
    const rows = [
      row({ id: "b1", creator: "breaker", cls: "verified_outlier", facts: { baselineReliability: "reliable", outlierRatio: 12 } }),
      row({ id: "s1", creator: "steady", cls: "high_performer" }),
      row({ id: "s2", creator: "steady", cls: "high_performer" }),
      row({ id: "o1", creator: "once", cls: "high_performer" }),
    ];
    const picks = selectCreators(rows, policy);
    expect(picks.map((p) => p.handle)).toEqual(["breaker", "steady"]);
    expect(picks[0]).toMatchObject({ breakouts: 1, reliableBreakouts: 1 });
    expect(creatorsGate(picks).ok).toBe(true);
  });

  it("never selects a large account with ordinary results", () => {
    const big = (id: string, over: Partial<RowSpec>) => row({ id, creator: "bigbrand", cls: "high_performer", followers: 500_000, ...over });
    // Normal for the account, or not compared yet: not proven at all.
    expect(selectCreators([big("x1", { flags: { typicalForAccount: true } }), big("x2", { flags: { typicalForAccount: true } })], policy)).toHaveLength(0);
    expect(selectCreators([big("y1", { flags: { largeAccountUnverified: true } }), big("y2", { flags: { largeAccountUnverified: true } })], policy)).toHaveLength(0);
    // Proven by reach alone, but barely above its own usual results: still ordinary for that account.
    expect(selectCreators([big("z1", { facts: { outlierRatio: 1.2 } }), big("z2", { facts: { outlierRatio: 1.3 } })], policy)).toHaveLength(0);
    // Clearly above its usual results on two posts: account-relative evidence.
    expect(selectCreators([big("w1", { facts: { outlierRatio: 2.5 } }), big("w2", { facts: { outlierRatio: 3 } })], policy)).toHaveLength(1);
    expect(creatorsGate([]).ok).toBe(false);
  });

  it("measures stats from library data and writes the title in code", () => {
    const pick = selectCreators([row({ id: "b1", creator: "breaker", cls: "verified_outlier", metrics: { views: 20_000 } })], policy)[0];
    expect(creatorStats(pick, { measured: 7, best: 30_000 }, 1_000)).toEqual({ breakouts: 1, posts_measured: 7, median_views: 1_000, best_views: 30_000 });
    expect(creatorStats(pick, undefined, null)).toEqual({ breakouts: 1, posts_measured: 1, median_views: null, best_views: 20_000 });
    expect(creatorTitle("breaker", { breakouts: 1 }, 1, "Local SEO")).toBe("@breaker — 1 breakout post on Local SEO");
    expect(creatorTitle("steady", { breakouts: 0 }, 2, "Local SEO")).toBe("@steady — 2 strong posts on Local SEO");
  });
});

describe("minimum evidence", () => {
  it("momentum needs 3 rising posts from 2 creators; old proven posts do not count", () => {
    const rows = [
      row({ id: "e1", creator: "a", cls: "emerging", hoursAgo: 3 }),
      row({ id: "y1", creator: "b", cls: "high_performer", hoursAgo: 30 }),
      row({ id: "o1", creator: "c", cls: "high_performer", hoursAgo: 100 }),
      row({ id: "d1", creator: "d", cls: "discussion", hoursAgo: 2 }),
    ];
    const pool = momentumPool(rows, DEFAULT_POLICY, NOW);
    expect(pool.map((r) => r.id)).toEqual(["e1", "y1"]);
    expect(momentumGate(pool).ok).toBe(false);
    const more = momentumPool([...rows, row({ id: "e2", creator: "a", cls: "emerging", hoursAgo: 5 })], DEFAULT_POLICY, NOW);
    expect(momentumGate(more).ok).toBe(true);
    const oneCreator = ["1", "2", "3"].map((n) => row({ id: `s${n}`, creator: "solo", cls: "emerging", hoursAgo: 4 }));
    expect(momentumGate(momentumPool(oneCreator, DEFAULT_POLICY, NOW)).ok).toBe(false);
  });

  it("voices need 4 posts with interactions from 3 accounts; debates need replies or quotes", () => {
    const talk = (id: string, creator: string, metrics: Partial<Metrics>) => row({ id, creator, cls: "discussion", metrics });
    const rows = [
      talk("v1", "a", { likes: 3 }),
      talk("v2", "b", { likes: 2 }),
      talk("v3", "c", { likes: 0, replies: 4 }),
      talk("v4", "c", { likes: 1, quotes: 2 }),
      talk("v5", "d", { likes: 0, replies: 0, reposts: 0, quotes: 0, bookmarks: 0 }),
    ];
    const voices = voicesPool(rows);
    expect(voices.map((r) => r.id)).toEqual(["v1", "v2", "v3", "v4"]);
    expect(voicesGate(voices).ok).toBe(true);
    const debates = debatesPool(rows);
    expect(debates.map((r) => r.id)).toEqual(["v3", "v4"]);
    expect(debatesGate(debates).ok).toBe(false);
  });

  it("patterns need 4 proven posts from patternMinCreators creators", () => {
    const oneCreator = ["1", "2", "3", "4", "5"].map((n) => row({ id: `p${n}`, creator: "solo", cls: "high_performer" }));
    expect(patternsGate(patternsPool(oneCreator), DEFAULT_POLICY).ok).toBe(false);
    const two = [...oneCreator.slice(0, 3), row({ id: "q1", creator: "other", cls: "verified_outlier" }), row({ id: "q2", creator: "x", cls: "discussion" })];
    expect(patternsPool(two)).toHaveLength(4);
    expect(patternsGate(patternsPool(two), DEFAULT_POLICY).ok).toBe(true);
    expect(patternsGate(patternsPool(two), policyWith({ patternMinCreators: 3 })).ok).toBe(false);
  });

  it("opportunities need 2 fresh findings and 2 proven or emerging posts", () => {
    const pool = [row({ id: "a", creator: "a", cls: "high_performer" }), row({ id: "b", creator: "b", cls: "emerging" })];
    expect(opportunitiesGate(1, pool).ok).toBe(false);
    expect(opportunitiesGate(2, pool.slice(0, 1)).ok).toBe(false);
    expect(opportunitiesGate(2, pool).ok).toBe(true);
  });
});

describe("references", () => {
  it("only supplied aliases may be cited; repeats are removed and proof comes first, one per creator", () => {
    const items = [
      item({ alias: "P1", handle: "a", role: "discussion", score: 99 }),
      item({ alias: "P2", handle: "a", role: "example", score: 50 }),
      item({ alias: "P3", handle: "a", role: "example", score: 70 }),
      item({ alias: "P4", handle: "b", role: "emerging", score: 40 }),
    ];
    const cited = chooseCited(items, ["P9", "P1", "[P2]", "P2", "p3", "P4", 7]);
    // P9 and 7 are not supplied aliases; "[P2]" and "p3" resolve; the repeat of P2 is dropped.
    expect(cited.map((c) => c.alias)).toEqual(["P3", "P4", "P2", "P1"]);
    expect(chooseCited(items, ["P1", "P2", "P3", "P4"], 2).map((c) => c.alias)).toEqual(["P3", "P4"]);
    expect(chooseCited(items, ["P7", "P8"])).toEqual([]);
  });

  it("re-addresses text written against one alias to another and drops references to other posts", () => {
    expect(retargetReference("Like [P1], this one opens with the result [P3].", "P3", "P1")).toBe("Like, this one opens with the result [P1].");
    expect(retargetReference("It opens with the result [P1][P2].", "P1", "P1")).toBe("It opens with the result [P1].");
    expect(retargetReference("P13 and P3 differ.", "P3", "P1")).toBe("and P1 differ.");
  });

  it("strips references from titles and unknown references from text", () => {
    expect(stripReferences("Hands-on walkthroughs [P1][P2]")).toBe("Hands-on walkthroughs");
    expect(stripReferences("Seen in P3 and [P4, P5].")).toBe("Seen in and.");
    const allowed = new Set(["P1", "P3"]);
    expect(keepKnownReferences("Owners ask where to start [P1][P2] and why [P2, P3].", allowed)).toBe("Owners ask where to start [P1] and why [P3].");
    expect(keepKnownReferences("Nothing to see [P9].", allowed)).toBe("Nothing to see.");
  });
});

describe("wording and figure guard", () => {
  const cited = [item({ alias: "P1", handle: "a", metrics: { views: 12_400, likes: 300, replies: 12, reposts: 4, quotes: 1, bookmarks: 9 } })];

  it("drops sentences with figures the evidence does not support and keeps supported ones", () => {
    const guard = makeGuard(cited, TOPIC);
    expect(guardText("It reached 12,400 views [P1]. It earned 9x more reach than usual. People keep asking for checklists.", guard)).toBe(
      "It reached 12,400 views [P1]. People keep asking for checklists.",
    );
    expect(guardText("Posts like this grew 340% in a week.", guard)).toBe("");
  });

  it("drops internal and overclaiming sentences and uses customer words", () => {
    expect(applyWording("Grok found these posts. This outlier stands out against its baseline.")).toBe("This breakout stands out against its usual results.");
    expect(applyWording("This is a guaranteed win. Real-time numbers show it. It works.")).toBe("It works.");
    // A subject about language models may say so.
    expect(applyWording("Language models answer local questions.", "Language models for marketing")).toBe("Language models answer local questions.");
  });

  it("titles carry no handles or links unless the finding is about that account or post", () => {
    const guard = makeGuard(cited, TOPIC);
    expect(guardTitle("Checklists from @someone win https://example.com/x [P1]", guard)).toBe("Checklists from win");
    expect(guardTitle("Breakout on Local SEO from @someone", guard, { keepHandles: true })).toBe("Breakout on Local SEO from @someone");
    const long = guardTitle("word ".repeat(60), guard);
    expect(long.length).toBeLessThanOrEqual(TITLE_MAX);
    expect(long.endsWith("…")).toBe(true);
  });

  it("clips summaries at a sentence end when one falls late enough", () => {
    const text = `${"A".repeat(200)}. ${"B".repeat(200)}.`;
    expect(clipText(text, SUMMARY_MAX, { sentence: true })).toBe(`${"A".repeat(200)}.`);
    expect(clipText("short", SUMMARY_MAX)).toBe("short");
    expect(clipText("one two three [P1", 16)).toBe("one two three…");
  });

  it("treats a number in the subject's own name as part of the name, not as a claim", () => {
    const named = { name: "10k steps a day", description: null };
    expect(guardTitle("@a — 1 breakout post on 10k steps a day", makeGuard(cited, named), { keepHandles: true })).toBe("@a — 1 breakout post on 10k steps a day");
    // Elsewhere the same figure is still unsupported.
    expect(guardText("This post reached 10k views.", makeGuard(cited, TOPIC))).toBe("");
  });

  it("supports creator stats only through code-computed numbers", () => {
    const support = supportFromEvidence(cited, emptySupport());
    expect(support.amounts).toContain(12_400);
  });
});

describe("drafts", () => {
  const evidence = [item({ alias: "P1", handle: "a", role: "example" }), item({ alias: "P2", handle: "b", role: "example" })];
  const base = {
    kind: "pattern" as const,
    lens: "patterns" as const,
    topicId: "t1",
    runId: "r1",
    now: NOW,
    title: "The takeaway comes first",
    summary: "",
    body: { kind: "pattern" as const, pattern_kind: "hook" as const, observed: "They open with the result.", interpretation: "Readers decide fast.", evidence },
    level: "signal" as const,
    noveltyKey: "theme:first-takeaway",
  };

  it("computes creators, post ids and score from the frozen evidence; summary falls back to the main text", () => {
    const draft = assembleDraft(base);
    expect(draft).not.toBeNull();
    expect(draft?.independentCreators).toBe(2);
    expect(draft?.postIds).toEqual(evidence.map((e) => e.post_id));
    expect(draft?.summary).toBe("They open with the result.");
    expect(draftProblem(draft!, "patterns", "t1")).toBeNull();
    expect(draftProblem(draft!, "voices", "t1")).toBe("kind_not_written_by_lens");
    expect(draftProblem(draft!, "patterns", "t2")).toBe("wrong_topic");
    expect(draftProblem({ ...draft!, independentCreators: 5 }, "patterns", "t1")).toBe("creator_count_mismatch");
  });

  it("drops a draft whose title or main text did not survive the guards", () => {
    expect(assembleDraft({ ...base, title: "" })).toBeNull();
    expect(assembleDraft({ ...base, body: { ...base.body, observed: "" } })).toBeNull();
    expect(assembleDraft({ ...base, body: { ...base.body, evidence: [] } })).toBeNull();
  });

  it("never lets ordinary discussion stand as proof of a pattern", () => {
    const withTalk = assembleDraft({ ...base, body: { ...base.body, evidence: [...evidence, item({ alias: "P3", handle: "c", role: "discussion" })] } });
    expect(draftProblem(withTalk!, "patterns", "t1")).toBe("discussion_as_proof");
  });
});

describe("debates", () => {
  it("keeps distinct positions and summarises them in code", () => {
    expect(cleanPositions(["It pays off.", "it pays off", "", "It is wasted effort."])).toEqual(["It pays off.", "It is wasted effort."]);
    expect(debateSummary(["It pays off", "It is wasted effort."])).toBe("Some say: It pays off. Others say: It is wasted effort.");
  });
});

describe("opportunities", () => {
  const posts = ["I changed one thing in how we handle reviews and our calls doubled the next month, here is the exact process we used"];

  it("rejects a hook that reuses a post's wording", () => {
    expect(
      passesOriginality(
        { hook: "I changed one thing in how we handle reviews and our calls doubled the next month", original_angle: "Use your own numbers." },
        posts,
      ),
    ).toBe(false);
    expect(passesOriginality({ hook: "Most local shops skip the one review reply that matters.", original_angle: "Use your own numbers." }, posts)).toBe(true);
    expect(passesOriginality({ hook: "", original_angle: "Anything." }, posts)).toBe(false);
  });

  it("digests fresh findings with their plain labels", () => {
    const digest = findingsDigest([{ kind: "pattern", title: "The takeaway comes first", summary: "Posts open with the result [P1] [P2]." }]);
    expect(digest).toContain("What keeps working: The takeaway comes first — Posts open with the result.");
  });
});

describe("related subjects", () => {
  it("keeps generic subject names and drops identifying or junk leads", () => {
    const leads = [
      "Google Business Profile",
      "@seoguru",
      "https://example.com/local",
      "#localseo #marketing",
      "LocalSeoTipsDaily",
      "a very long related subject name that keeps going",
      "Local SEO",
      "local seo",
      "Review management",
      "review management",
      "YouTube",
      42,
      "Citation building",
    ];
    expect(cleanRelatedSubjects(leads, "Local SEO", 10)).toEqual(["Google Business Profile", "Review management", "YouTube", "Citation building"]);
    expect(cleanRelatedSubjects(leads, "Local SEO", 2)).toEqual(["Google Business Profile", "Review management"]);
  });
});

describe("sweep outcome", () => {
  it("is partial when collection stopped short of its targets", () => {
    expect(sweepQuality({ lastDecision: { action: "synthesize", sufficient: true, reasons: ["targets_met"], gaps: [] }, stopReason: null })).toEqual({
      status: "complete",
      quality: { sufficient: true, reasons: ["targets_met"], limitations: [] },
    });
    expect(sweepQuality({ lastDecision: { action: "synthesize", sufficient: false, reasons: ["max_rounds"], gaps: ["Few creators"] }, stopReason: null }).status).toBe("partial");
    expect(sweepQuality({ lastDecision: null, stopReason: "Budget reached" })).toEqual({
      status: "partial",
      quality: { sufficient: false, reasons: [], limitations: ["Budget reached"] },
    });
  });
});
