import { describe, expect, it } from "vitest";
import { DEFAULT_POLICY } from "@/lib/settings/policy";
import { checkOriginality, longestSharedRun, words } from "@/lib/intel/originality";
import type { EvidenceTally } from "@/lib/intel/select";
import { classifyTrend, type TrendPost } from "@/lib/intel/trend";
import { confidenceFor, evaluateSufficiency, targetsFor, type SufficiencyInput } from "@/lib/research/sufficiency";

const NOW = new Date("2026-12-10T12:00:00Z");
const HOUR = 3_600_000;
const rules = { signalMinCreators: 2, trendMinCreators: 5 };

function tp(creator: string, ageHours: number, cls: TrendPost["classification"] = "high_performer", velocity: number | null = null, observedAgoHours = 1): TrendPost {
  return { creatorKey: creator, postedAt: new Date(NOW.getTime() - ageHours * HOUR), classification: cls, observedVelocity: velocity, observedAt: new Date(NOW.getTime() - observedAgoHours * HOUR) };
}

describe("trend evidence", () => {
  it("one creator is never a trend, however many posts", () => {
    const v = classifyTrend({ posts: [tp("a", 5), tp("a", 9), tp("a", 20)], now: NOW, rules });
    expect(v.status).toBe("isolated");
    expect(v.basis).toMatch(/Only 1 independent creator/);
  });

  it("ordinary discussion does not count as support", () => {
    const v = classifyTrend({ posts: [tp("a", 5, "discussion"), tp("b", 9, "discussion"), tp("c", 20, "unqualified")], now: NOW, rules });
    expect(v.status).toBe("isolated");
    expect(v.supportingPosts).toBe(0);
  });

  it("several independent creators make a signal, not proof of growth", () => {
    const v = classifyTrend({ posts: [tp("a", 5), tp("b", 30, "emerging"), tp("c", 70)], now: NOW, rules });
    expect(v.status).toBe("emerging_signal");
    expect(v.independentCreators).toBe(3);
    expect(v.basis).toMatch(/3 independent creators posted about this in the last 3 days/);
    expect(v.basis).toMatch(/Growth is not established/);
  });

  it("many creators without measurements are still only a signal", () => {
    const v = classifyTrend({ posts: ["a", "b", "c", "d", "e", "f"].map((c, i) => tp(c, 10 + i * 5)), now: NOW, rules });
    expect(v.status).toBe("emerging_signal");
    expect(v.basis).toMatch(/Not enough repeated measurements/);
  });

  it("growth is demonstrated by posts still gaining between real observations", () => {
    const posts = [tp("a", 10, "emerging", 220), tp("b", 14, "high_performer", 90), tp("c", 20, "emerging", 40), tp("d", 40), tp("e", 60)];
    const v = classifyTrend({ posts, now: NOW, rules });
    expect(v.status).toBe("demonstrated_growth");
    expect(v.basis).toMatch(/3 of their posts were still gaining views between our checks/);
  });

  it("stale measurements and single-creator momentum do not demonstrate growth", () => {
    const stale = [tp("a", 200, "emerging", 220, 100), tp("b", 200, "emerging", 90, 100), tp("c", 200, "emerging", 40, 100), tp("d", 40), tp("e", 60)];
    expect(classifyTrend({ posts: stale, now: NOW, rules }).status).toBe("emerging_signal");
    const oneCreator = [tp("a", 10, "emerging", 220), tp("a", 14, "emerging", 90), tp("a", 20, "emerging", 40), tp("b", 40), tp("c", 60), tp("d", 60), tp("e", 60)];
    expect(classifyTrend({ posts: oneCreator, now: NOW, rules }).status).toBe("emerging_signal");
  });

  it("growth is demonstrated by more creators than an earlier look", () => {
    const posts = ["a", "b", "c", "d", "e", "f"].map((c, i) => tp(c, 10 + i * 5));
    const grown = classifyTrend({ posts, now: NOW, rules, prior: { at: new Date(NOW.getTime() - 48 * HOUR), creators: 3 } });
    expect(grown.status).toBe("demonstrated_growth");
    expect(grown.basis).toMatch(/up from 3 when we looked 2 days earlier/);
    const tooSoon = classifyTrend({ posts, now: NOW, rules, prior: { at: new Date(NOW.getTime() - 2 * HOUR), creators: 3 } });
    expect(tooSoon.status).toBe("emerging_signal");
    const flat = classifyTrend({ posts, now: NOW, rules, prior: { at: new Date(NOW.getTime() - 48 * HOUR), creators: 5 } });
    expect(flat.status).toBe("emerging_signal");
  });
});

describe("originality guard", () => {
  const source = "Most people think link building is dead. It is not. Here are the 7 link building tactics that still work in 2026 and why nobody talks about them";

  it("tokenises without URLs and punctuation", () => {
    expect(words("Hello, WORLD! https://t.co/abc it's 2026")).toEqual(["hello", "world", "it's", "2026"]);
    expect(longestSharedRun(["a", "b", "c", "d"], ["x", "b", "c", "d", "y"])).toBe(3);
  });

  it("rejects a draft that reuses the source's wording", () => {
    const copy = "Hot take: most people think link building is dead. It is not. Here are the 7 link building tactics that still work today";
    const r = checkOriginality(copy, ["unrelated text about cooking pasta at home", source]);
    expect(r.original).toBe(false);
    expect(r.longestSharedRun).toBeGreaterThanOrEqual(8);
    expect(r.closestSource).toBe(1);
  });

  it("accepts a draft that uses the idea in its own words", () => {
    const own = "We audited 40 client sites last quarter. The ones still earning links all did one unglamorous thing: they published original data. Three ways to do it without a research budget";
    const r = checkOriginality(own, [source]);
    expect(r.original).toBe(true);
    expect(r.longestSharedRun).toBeLessThan(4);
  });

  it("handles empty input", () => {
    expect(checkOriginality("", [source]).original).toBe(true);
    expect(checkOriginality("some draft text here", []).closestSource).toBeNull();
  });
});

function tally(partial: Omit<Partial<EvidenceTally>, "byClass"> & { byClass?: Partial<EvidenceTally["byClass"]> } = {}): EvidenceTally {
  const byClass = { verified_outlier: 0, high_performer: 0, emerging: 0, discussion: 0, unqualified: 0, ...(partial.byClass ?? {}) };
  return { total: Object.values(byClass).reduce((a, b) => a + b, 0), proven: 0, provenCreators: 0, awaitingBaseline: 0, ...partial, byClass };
}

function input(partial: Partial<SufficiencyInput> = {}): SufficiencyInput {
  return {
    mode: "discover_content",
    depthName: "standard",
    depth: DEFAULT_POLICY.research.standard,
    sources: DEFAULT_POLICY.sources,
    tally: tally(),
    signalCreators: 0,
    discussionCreators: 0,
    round: 1,
    postsFetched: 40,
    maxPostsPerRun: DEFAULT_POLICY.collection.maxPostsPerRun,
    baselinesUsed: 0,
    provenByRound: [0],
    relevantByRound: [10],
    ...partial,
  };
}

describe("adaptive research decisions", () => {
  it("scales targets with depth and mode", () => {
    expect(targetsFor("discover_content", "standard", DEFAULT_POLICY.sources)).toEqual({ examples: 6, creators: 4 });
    expect(targetsFor("discover_content", "quick", DEFAULT_POLICY.sources)).toEqual({ examples: 3, creators: 2 });
    expect(targetsFor("discover_content", "deep", DEFAULT_POLICY.sources)).toEqual({ examples: 9, creators: 6 });
    expect(targetsFor("audience_voice", "standard", DEFAULT_POLICY.sources)).toEqual({ examples: 12, creators: 8 });
    expect(targetsFor("post_investigation", "deep", DEFAULT_POLICY.sources)).toEqual({ examples: 1, creators: 1 });
  });

  it("stops as soon as the evidence is sufficient — post counts are never the goal", () => {
    const d = evaluateSufficiency(input({ tally: tally({ proven: 7, provenCreators: 5, byClass: { verified_outlier: 3, high_performer: 4 } }) }));
    expect(d).toMatchObject({ action: "synthesize", sufficient: true });
  });

  it("verifies promising posts before anything else", () => {
    const d = evaluateSufficiency(input({ tally: tally({ proven: 7, provenCreators: 5, awaitingBaseline: 9, byClass: { high_performer: 7 } }) }));
    expect(d.action).toBe("verify");
    expect(d.verifyCount).toBe(5);
    const spent = evaluateSufficiency(input({ baselinesUsed: 5, tally: tally({ proven: 7, provenCreators: 5, awaitingBaseline: 9, byClass: { high_performer: 7 } }) }));
    expect(spent.action).toBe("synthesize");
  });

  it("tries another approach when the evidence is thin", () => {
    const d = evaluateSufficiency(input({ tally: tally({ proven: 2, provenCreators: 1, byClass: { high_performer: 2, discussion: 12 } }) }));
    expect(d.action).toBe("refine");
    expect(d.sufficient).toBe(false);
    expect(d.gaps.join(" ")).toMatch(/2 proven examples so far; aiming for 6/);
    expect(d.gaps.join(" ")).toMatch(/1 creator; aiming for at least 4/);
  });

  it("does not loop forever: round limit, collection ceiling, and a quiet niche all end the search honestly", () => {
    const thin = tally({ proven: 1, provenCreators: 1, byClass: { high_performer: 1 } });
    expect(evaluateSufficiency(input({ tally: thin, round: 3 })).reasons).toContain("round_limit");
    expect(evaluateSufficiency(input({ tally: thin, postsFetched: 400 })).reasons).toContain("collection_ceiling");
    const quiet = evaluateSufficiency(input({ tally: thin, round: 2, provenByRound: [0, 0], relevantByRound: [1, 2] }));
    expect(quiet.action).toBe("synthesize");
    expect(quiet.reasons).toContain("diminishing_returns");
    expect(quiet.gaps.join(" ")).toMatch(/appears to be quiet/);
    const stillFinding = evaluateSufficiency(input({ tally: thin, round: 2, provenByRound: [0, 1], relevantByRound: [1, 9] }));
    expect(stillFinding.action).toBe("refine");
  });

  it("audience research is judged on voices, not on reach", () => {
    const d = evaluateSufficiency(input({ mode: "audience_voice", tally: tally({ byClass: { discussion: 14 } }), discussionCreators: 11 }));
    expect(d).toMatchObject({ action: "synthesize", sufficient: true });
  });

  it("a post investigation needs the post and the creator's history", () => {
    expect(evaluateSufficiency(input({ mode: "post_investigation", investigation: { postFound: false, baselineSettled: false } })).action).toBe("refine");
    expect(evaluateSufficiency(input({ mode: "post_investigation", investigation: { postFound: true, baselineSettled: true } })).sufficient).toBe(true);
  });

  it("confidence comes from the evidence", () => {
    const targets = { examples: 6, creators: 4 };
    expect(confidenceFor({ mode: "discover_content", sufficient: true, targets, tally: tally({ proven: 7, byClass: { verified_outlier: 2, high_performer: 5 } }) })).toBe("strong");
    expect(confidenceFor({ mode: "discover_content", sufficient: true, targets, tally: tally({ proven: 7, byClass: { high_performer: 7 } }) })).toBe("moderate");
    expect(confidenceFor({ mode: "discover_content", sufficient: false, targets, tally: tally({ proven: 3, byClass: { high_performer: 3 } }) })).toBe("moderate");
    expect(confidenceFor({ mode: "discover_content", sufficient: false, targets, tally: tally({ proven: 1, byClass: { high_performer: 1 } }) })).toBe("limited");
  });
});
