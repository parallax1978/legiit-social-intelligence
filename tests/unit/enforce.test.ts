import { describe, expect, it } from "vitest";
import type { Assessment } from "@/lib/intel/types";
import {
  assertNoLowReach,
  cleanFollowups,
  enforceReport,
  evidenceMixFor,
  finalizeReport,
  hasProofWording,
  reportSupport,
  reserveSmallCreators,
  stripUnknownRefs,
  stripUnsupportedFigures,
  type EnforceContext,
  type ReserveRow,
} from "@/lib/research/engine/enforce";
import {
  NO_EVIDENCE_HEADLINE,
  NOT_A_TREND,
  SAMPLES_NOTE,
  WRITING_INCOMPLETE,
  codeCaveats,
  codeReport,
  noEvidenceReport,
  stopSentence,
  summarizeSetAside,
  summaryFromEvidence,
} from "@/lib/research/engine/fallback";
import { ReportSchema, type Brief, type EvidenceItem, type Report, type ReportDraft, type ResearchMode } from "@/lib/research/types";

const NOW = new Date("2026-12-10T12:00:00Z");
const HOUR = 3_600_000;

type EvOpts = {
  handle?: string;
  role?: EvidenceItem["role"];
  classification?: EvidenceItem["classification"];
  text?: string;
  views?: number;
  followers?: number;
  ageHours?: number;
};

function ev(alias: string, o: EvOpts = {}): EvidenceItem {
  const role = o.role ?? "example";
  const classification = o.classification ?? (role === "emerging" ? "emerging" : role === "discussion" ? "discussion" : "verified_outlier");
  const handle = o.handle ?? `creator_${alias.toLowerCase()}`;
  const views = o.views ?? 12_400;
  const id = `18${alias.slice(1).padStart(17, "0")}`;
  return {
    alias,
    post_id: `00000000-0000-4000-8000-${alias.slice(1).padStart(12, "0")}`,
    platform: "x",
    platform_post_id: id,
    url: `https://x.com/${handle}/status/${id}`,
    handle,
    display_name: null,
    followers: o.followers ?? 5000,
    text: o.text ?? `Post ${alias} about technical audits for small sites, with one worked example from a client project.`,
    post_type: "original",
    media_type: "none",
    posted_at: new Date(NOW.getTime() - (o.ageHours ?? 24) * HOUR).toISOString(),
    observed_at: NOW.toISOString(),
    metrics: { views, likes: 310, replies: 42, reposts: 18, quotes: 3, bookmarks: 55 },
    classification,
    score: 80,
    performance: `${views.toLocaleString("en-US")} views — about 6× this creator's usual results.`,
    facts: {
      age_hours: o.ageHours ?? 24,
      engagement_rate: 0.035,
      follower_reach: 2.48,
      baseline_median_views: 2000,
      baseline_sample: 20,
      baseline_reliability: "reliable",
      outlier_ratio: 6.2,
      niche_percentile: 0.95,
      observed_velocity: null,
      observation_count: 1,
    },
    flags: {
      typical_for_account: false,
      large_account_unverified: false,
      still_growing: false,
      exceptional: false,
      small_account: false,
      views_unavailable: false,
      weak_engagement: false,
    },
    relevance: 0.9,
    role,
    analysis: null,
    evidence_kind: "provider_reported",
  };
}

function draft(overrides: Partial<ReportDraft> = {}): ReportDraft {
  return {
    headline: "What works in technical SEO right now",
    answer: "The strongest posts lead with one concrete lesson [P1].",
    key_findings: [],
    patterns: [],
    trends: [],
    audience: [],
    debates: [],
    opportunities: [],
    creators: [],
    limitations: [],
    followups: [],
    ...overrides,
  };
}

function ctxFor(evidence: EvidenceItem[], o: Partial<EnforceContext> = {}): EnforceContext {
  return {
    mode: "discover_content",
    evidence,
    investigatedAlias: null,
    now: NOW,
    rules: { patternMinCreators: 2, signalMinCreators: 2, trendMinCreators: 5 },
    caveats: [SAMPLES_NOTE],
    confidence: "moderate",
    support: reportSupport(evidence, { relevant: 14, proven: 3 }, []),
    ...o,
  };
}

const brief: Brief = {
  objective: "Find what is working in technical SEO posts",
  mode: "discover_content",
  topic: { name: "Technical SEO", description: "Site audits, crawling and indexing." },
  relevance: { scope: "Search engine optimisation for websites.", include: [], exclude: ["gardening seeds"] },
  audience: null,
  window_days: 30,
  language: "en",
  wants: ["examples"],
  handles: [],
  post_urls: [],
  assumptions: [],
};

const BANNED = /\b(grok|xai|model|models|provider|baseline|outlier|corpus|qualified|unqualified|real-time|guaranteed|verified|ingest|pipeline|prompt|token)\b/i;

function customerText(report: Pick<Report, "headline" | "answer" | "key_findings" | "limitations" | "followups" | "creators">): string {
  return [
    report.headline,
    report.answer,
    ...report.key_findings.flatMap((k) => [k.title, k.detail]),
    ...report.limitations,
    ...report.followups,
    ...report.creators.map((c) => c.why),
  ].join("\n");
}

describe("references", () => {
  it("removes unknown aliases from evidence arrays and from the text, and drops items left with nothing", () => {
    const evidence = [ev("P1"), ev("P2", { handle: "other" })];
    const out = enforceReport(
      draft({
        answer: "Lead with the lesson [P1, P9]. Another case P9 shows nothing (P12).",
        key_findings: [
          { title: "Lessons first", detail: "Seen in [P1] and [P9].", evidence: ["P1", "P9"] },
          { title: "Ghost finding", detail: "Only an invented post [P9].", evidence: ["P9"] },
        ],
      }),
      ctxFor(evidence),
    );
    expect(out.body.key_findings).toHaveLength(1);
    expect(out.body.key_findings[0].evidence).toEqual(["P1"]);
    expect(out.body.key_findings[0].detail).toBe("Seen in [P1] and.");
    expect(out.body.answer).toBe("Lead with the lesson [P1]. Another case shows nothing.");
    expect(out.removed.no_supporting_evidence).toBe(1);
  });

  it("stripUnknownRefs leaves ordinary brackets alone", () => {
    expect(stripUnknownRefs("A list (three steps) and [P2] then [P1].", new Set(["P1"]))).toBe("A list (three steps) and then [P1].");
  });
});

describe("support rules", () => {
  const evidence = [ev("P1"), ev("P2", { role: "emerging", handle: "riser" }), ev("P3", { role: "discussion", handle: "chatter" })];

  it("a key finding resting only on discussion is dropped outside audience research", () => {
    const d = draft({ key_findings: [{ title: "People are confused", detail: "Many ask where to start [P3].", evidence: ["P3"] }] });
    expect(enforceReport(d, ctxFor(evidence)).body.key_findings).toHaveLength(0);
    expect(enforceReport(d, ctxFor(evidence, { mode: "audience_voice" })).body.key_findings).toHaveLength(1);
  });

  it("audience insights and debates may rest on discussion in every mode", () => {
    const out = enforceReport(
      draft({
        audience: [{ insight: "People ask where to start [P3].", kind: "question", evidence: ["P3"] }],
        debates: [{ topic: "Are audits worth it", positions: ["Yes", "No"], evidence: ["P3"] }],
      }),
      ctxFor(evidence),
    );
    expect(out.body.audience).toHaveLength(1);
    expect(out.body.debates).toHaveLength(1);
  });

  it("patterns, trends and creators never count discussion posts as support", () => {
    const out = enforceReport(
      draft({
        patterns: [{ name: "Questions as hooks", kind: "hook", observed: "They open with a question [P3].", interpretation: "Curiosity.", evidence: ["P3"] }],
        creators: [{ handle: "chatter", why: "Talks a lot.", evidence: ["P3"] }],
      }),
      ctxFor(evidence),
    );
    expect(out.body.patterns).toHaveLength(0);
    expect(out.body.creators).toHaveLength(0);
  });

  it("never cites a Low reach post, and refuses to accept one in the evidence", () => {
    const low = ev("P5", { classification: "unqualified", role: "discussion", handle: "tiny" });
    const out = enforceReport(
      draft({
        audience: [{ insight: "Someone said this [P5].", kind: "belief", evidence: ["P5"] }],
        key_findings: [{ title: "Works", detail: "See [P1] and [P5].", evidence: ["P1", "P5"] }],
      }),
      ctxFor([ev("P1"), low]),
    );
    expect(out.body.audience).toHaveLength(0);
    expect(out.body.key_findings[0].evidence).toEqual(["P1"]);
    expect(JSON.stringify(out.body)).not.toContain("P5");
    expect(() => assertNoLowReach([ev("P1"), low], null)).toThrow(/Low reach/);
    expect(() => assertNoLowReach([low], "P5")).not.toThrow();
  });
});

describe("early signals are not proof", () => {
  const evidence = [ev("P1"), ev("P2", { role: "emerging", handle: "riser" }), ev("P3", { role: "emerging", handle: "riser2" })];

  it("drops emerging-only items that use proof wording and orders the rest after proven ones", () => {
    const out = enforceReport(
      draft({
        key_findings: [
          { title: "Walkthroughs are gaining", detail: "Two recent posts are moving quickly [P2, P3].", evidence: ["P2", "P3"] },
          { title: "Checklists always win", detail: "This format is proven [P2].", evidence: ["P2"] },
          { title: "Lessons first", detail: "The breakout led with the lesson [P1].", evidence: ["P1"] },
          { title: "Promising, not yet proven", detail: "Video audits are not yet proven but rising [P3].", evidence: ["P3"] },
        ],
        opportunities: [
          {
            title: "The best format there is",
            topic: "Audits",
            hook: "Here is how I audit a site in ten minutes",
            format: "Thread",
            audience: "Owners",
            why: "Rising posts [P2].",
            original_angle: "Use one of your own client sites.",
            evidence: ["P2"],
          },
        ],
      }),
      ctxFor(evidence),
    );
    expect(out.body.key_findings.map((k) => k.title)).toEqual(["Lessons first", "Walkthroughs are gaining", "Promising, not yet proven"]);
    expect(out.body.opportunities).toHaveLength(0);
    expect(out.removed.proof_wording).toBe(2);
  });

  it("recognises proof wording but not its negation", () => {
    expect(hasProofWording("This always works")).toBe(true);
    expect(hasProofWording("It works every time")).toBe(true);
    expect(hasProofWording("Results are guaranteed")).toBe(true);
    expect(hasProofWording("Not yet proven, but promising")).toBe(false);
    expect(hasProofWording("Early and unproven")).toBe(false);
  });
});

describe("patterns", () => {
  it("counts independent creators in code and sets strength from the policy", () => {
    const evidence = [ev("P1", { handle: "alpha" }), ev("P2", { handle: "alpha" }), ev("P3", { handle: "beta" })];
    const out = enforceReport(
      draft({
        patterns: [
          { name: "Single creator habit", kind: "format", observed: "Both posts use a checklist [P1, P2].", interpretation: "Scannable.", evidence: ["P1", "P2"] },
          { name: "Shared habit", kind: "hook", observed: "They open with the result [P1, P3].", interpretation: "Clear payoff.", evidence: ["P1", "P3"] },
        ],
      }),
      ctxFor(evidence),
    );
    expect(out.body.patterns[0]).toMatchObject({ independent_creators: 1, strength: "single_example" });
    expect(out.body.patterns[1]).toMatchObject({ independent_creators: 2, strength: "repeated" });
    const strict = enforceReport(
      draft({ patterns: [{ name: "Shared habit", kind: "hook", observed: "Result first [P1, P3].", interpretation: "Payoff.", evidence: ["P1", "P3"] }] }),
      ctxFor(evidence, { rules: { patternMinCreators: 3, signalMinCreators: 2, trendMinCreators: 5 } }),
    );
    expect(strict.body.patterns[0].strength).toBe("single_example");
  });
});

describe("trends", () => {
  it("one creator's posts are not a trend: dropped with a limitation", () => {
    const evidence = [ev("P1", { handle: "solo", role: "emerging" }), ev("P2", { handle: "solo", role: "emerging" })];
    const out = enforceReport(draft({ trends: [{ name: "Audit videos", description: "Growing fast [P1, P2].", evidence: ["P1", "P2"] }] }), ctxFor(evidence));
    expect(out.body.trends).toHaveLength(0);
    expect(out.body.limitations.some((l) => l.startsWith(NOT_A_TREND))).toBe(true);
  });

  it("a trend resting on no usable post is dropped without a misleading one-creator note", () => {
    const evidence = [ev("P1", { handle: "a", role: "discussion" })];
    const out = enforceReport(draft({ trends: [{ name: "Audit videos", description: "Everyone is doing it [P1, P7].", evidence: ["P1", "P7"] }] }), ctxFor(evidence));
    expect(out.body.trends).toHaveLength(0);
    expect(out.removed.no_supporting_evidence).toBe(1);
    expect(out.body.limitations.some((l) => l.startsWith(NOT_A_TREND))).toBe(false);
  });

  it("status and basis are decided by code from the posts", () => {
    const evidence = [ev("P1", { handle: "a" }), ev("P2", { handle: "b", role: "emerging" }), ev("P3", { handle: "c", role: "discussion" })];
    const out = enforceReport(
      draft({ trends: [{ name: "Audit walkthroughs", description: "Clearly exploding everywhere [P1, P2, P3].", evidence: ["P1", "P2", "P3"] }] }),
      ctxFor(evidence),
    );
    expect(out.body.trends).toHaveLength(1);
    expect(out.body.trends[0]).toMatchObject({ status: "emerging_signal", independent_creators: 2, evidence: ["P1", "P2"] });
    expect(out.body.trends[0].basis).toMatch(/2 independent creators posted about this/);
  });

  it("an earlier look with fewer creators can show growth", () => {
    const evidence = ["a", "b", "c", "d", "e", "f"].map((h, i) => ev(`P${i + 1}`, { handle: h }));
    const out = enforceReport(
      draft({ trends: [{ name: "Audit walkthroughs", description: "More people post these [P1].", evidence: evidence.map((e) => e.alias) }] }),
      ctxFor(evidence, { priorTrend: () => ({ at: new Date(NOW.getTime() - 72 * HOUR), creators: 2 }) }),
    );
    expect(out.body.trends[0].status).toBe("demonstrated_growth");
    expect(out.body.trends[0].basis).toMatch(/up from 2/);
  });
});

describe("opportunities and creators", () => {
  const source = "Stop guessing which pages Google ignores and open the coverage report before you touch anything else on the site";
  const evidence = [ev("P1", { text: source, handle: "alpha" }), ev("P2", { handle: "beta" })];
  const opp = {
    title: "Coverage report walkthrough",
    topic: "Indexing",
    format: "Thread",
    audience: "Site owners",
    why: "The breakout shows demand [P1].",
    evidence: ["P1"],
  };

  it("drops an opportunity whose hook copies a post, or that has no angle of its own", () => {
    const out = enforceReport(
      draft({
        opportunities: [
          { ...opp, hook: "Stop guessing which pages Google ignores and open the coverage report before you touch anything", original_angle: "Your own site." },
          { ...opp, hook: "Three pages I fixed this week and what each one taught me", original_angle: "" },
          { ...opp, hook: "Three pages I fixed this week and what each one taught me", original_angle: "Walk through one of your own client sites." },
        ],
      }),
      ctxFor(evidence),
    );
    expect(out.body.opportunities).toHaveLength(1);
    expect(out.body.opportunities[0].original_angle).toBe("Walk through one of your own client sites.");
    expect(out.removed.copied).toBe(1);
    expect(out.removed.no_original_angle).toBe(1);
  });

  it("keeps creators that authored evidence, merging duplicates", () => {
    const out = enforceReport(
      draft({
        creators: [
          { handle: "@Alpha", why: "Strong breakout [P1].", evidence: ["P1"] },
          { handle: "alpha", why: "Again.", evidence: [] },
          { handle: "nobody", why: "Not in the evidence.", evidence: ["P1"] },
        ],
      }),
      ctxFor(evidence),
    );
    expect(out.body.creators).toEqual([{ handle: "alpha", why: "Strong breakout [P1].", evidence: ["P1"] }]);
  });
});

describe("figures", () => {
  const evidence = [ev("P1", { views: 12_400 }), ev("P2", { handle: "b" })];

  it("finds unsupported figures, and removal keeps supported ones", () => {
    const ctx = ctxFor(evidence);
    const out = enforceReport(
      draft({
        answer: "Posts like this get 73% more replies. The breakout reached 12,400 views [P1].",
        key_findings: [{ title: "Lessons first", detail: "This lifts engagement 4.5x on average. It led with the lesson [P1].", evidence: ["P1"] }],
        limitations: ["Only 2.3M posts were checked."],
      }),
      ctx,
    );
    expect(out.unsupported.map((f) => f.raw).sort()).toEqual(["2.3M", "4.5x", "73%"]);
    const stripped = stripUnsupportedFigures(out.body, ctx.support);
    expect(stripped.answer).toBe("The breakout reached 12,400 views [P1].");
    expect(stripped.key_findings[0].detail).toBe("It led with the lesson [P1].");
    expect(stripped.limitations.join(" ")).not.toContain("2.3M");
  });

  it("a text emptied by removal is replaced by a sentence written by code", () => {
    const ctx = ctxFor(evidence);
    const out = enforceReport(draft({ key_findings: [{ title: "Lessons first", detail: "Engagement rises 85% [P1].", evidence: ["P1"] }] }), ctx);
    const stripped = stripUnsupportedFigures(out.body, ctx.support);
    expect(stripped.key_findings[0].detail).toMatch(/measured numbers are listed/);
  });
});

describe("followups and limitations", () => {
  it("keeps only answerable questions, at most five", () => {
    const out = cleanFollowups([
      "Which hooks work best for audits [P2]?",
      "What should I post on LinkedIn?",
      "Look at smaller accounts",
      "How do top posts handle replies",
      "What is the revenue of these creators?",
      "Which creators are rising?",
      "Who posts most about crawling?",
      "Why do checklists travel?",
      "What do people ask about schema?",
    ]);
    expect(out).toEqual([
      "Which hooks work best for audits?",
      "How do top posts handle replies?",
      "Which creators are rising?",
      "Who posts most about crawling?",
      "Why do checklists travel?",
    ]);
  });

  it("puts code caveats first, removes duplicates and keeps each short", () => {
    const evidence = [ev("P1")];
    const out = enforceReport(draft({ limitations: [SAMPLES_NOTE, "x".repeat(400), "  "] }), ctxFor(evidence, { caveats: [SAMPLES_NOTE, "We found 1 proven example."] }));
    expect(out.body.limitations[0]).toBe(SAMPLES_NOTE);
    expect(out.body.limitations.filter((l) => l === SAMPLES_NOTE)).toHaveLength(1);
    expect(out.body.limitations.every((l) => l.length <= 240 && l.length > 0)).toBe(true);
  });

  it("confidence is the code's, never the writer's", () => {
    const out = enforceReport(draft(), ctxFor([ev("P1")], { confidence: "limited" }));
    expect(out.body.confidence).toBe("limited");
  });
});

describe("fallback after enforcement", () => {
  it("writes the answer from the evidence when nothing cites a post", () => {
    const evidence = [ev("P1", { handle: "alpha" }), ev("P2", { role: "emerging", handle: "riser" }), ev("P3", { role: "discussion", handle: "chatter" })];
    const ctx = ctxFor(evidence);
    const out = enforceReport(draft({ answer: "", key_findings: [{ title: "Invented", detail: "Ghost [P9].", evidence: ["P9"] }] }), ctx);
    const { report, usedFallback } = finalizeReport(out.body, { ctx, question: "What works in technical SEO?", brief, window: { from: "2026-11-10", to: "2026-12-10" } });
    expect(usedFallback).toBe(true);
    expect(ReportSchema.safeParse(report).success).toBe(true);
    expect(report.headline).toBe("We found 1 proven example on Technical SEO");
    expect(report.answer).toContain("[P1] @alpha (Breakout)");
    expect(report.answer).toContain("Early signals (Emerging: promising, but not yet proven)");
    expect(report.answer).toContain("not proof of what performs");
    expect(report.answer.indexOf("[P1]")).toBeLessThan(report.answer.indexOf("[P2]"));
    expect(report.key_findings.length).toBeGreaterThan(0);
    expect(report.evidence).toHaveLength(3);
  });

  it("decides after the figure check: items that lost their title to it leave nothing cited, so the answer comes from the evidence", () => {
    const evidence = [ev("P1", { handle: "alpha" }), ev("P2", { handle: "beta" })];
    const ctx = ctxFor(evidence);
    const out = enforceReport(
      draft({
        answer: "Lead with the lesson [P1].",
        key_findings: [{ title: "Lessons first lift replies 73%", detail: "Led with the lesson [P1].", evidence: ["P1"] }],
        creators: [],
      }),
      ctx,
    );
    expect(out.body.key_findings).toHaveLength(1);
    const { report, usedFallback } = finalizeReport(out.body, { ctx, question: "What works in technical SEO?", brief, window: { from: "2026-11-10", to: "2026-12-10" } });
    expect(usedFallback).toBe(true);
    expect(ReportSchema.safeParse(report).success).toBe(true);
    expect(customerText(report)).not.toContain("73%");
    expect(report.key_findings.some((k) => k.evidence.length > 0)).toBe(true);
    expect(report.answer).toContain("[P1] @alpha (Breakout)");
  });

  it("keeps the writer's report when it cites evidence", () => {
    const evidence = [ev("P1")];
    const ctx = ctxFor(evidence);
    const out = enforceReport(draft({ key_findings: [{ title: "Lessons first", detail: "Led with the lesson [P1].", evidence: ["P1"] }] }), ctx);
    const { report, usedFallback } = finalizeReport(out.body, { ctx, question: "q", brief, window: { from: "2026-11-10", to: "2026-12-10" } });
    expect(usedFallback).toBe(false);
    expect(report.answer).toBe("The strongest posts lead with one concrete lesson [P1].");
  });
});

function row(id: string, o: { creator?: string; score: number; followers: number | null; small?: boolean; cls?: Assessment["classification"] }): ReserveRow {
  return {
    id,
    creatorKey: o.creator ?? id,
    relevance: 1,
    post: { followers: o.followers },
    assessment: {
      classification: o.cls ?? "verified_outlier",
      score: o.score,
      flags: {
        viewsUnavailable: false,
        typicalForAccount: false,
        largeAccountUnverified: false,
        stillGrowing: false,
        exceptional: false,
        smallAccount: o.small ?? false,
        belowAccountUsual: false,
        weakEngagement: false,
        needsBaseline: false,
      },
    },
  };
}

describe("smaller-creator reserve", () => {
  const opts = { exampleSlots: 6, smallAccountFollowers: 10_000, maxPerCreator: 2 };
  const large = ["L1", "L2", "L3", "L4", "L5", "L6"].map((id, i) => row(id, { score: 95 - i, followers: 500_000 }));
  const small = [row("S1", { score: 70, followers: 2_000 }), row("S2", { score: 72, followers: 3_000 }), row("S3", { score: 60, followers: null, small: true })];

  it("swaps the weakest large-account examples for the best small-account ones until a third are small", () => {
    const out = reserveSmallCreators(large, [...large, ...small], opts);
    expect(out.map((r) => r.id)).toEqual(["L1", "L2", "L3", "L4", "S2", "S1"]);
  });

  it("does nothing when enough small accounts are already shown", () => {
    const picked = [large[0], large[1], small[0], small[1]];
    expect(reserveSmallCreators(picked, [...large, ...small], opts)).toEqual(picked);
  });

  it("counts the small-account flag when followers are unknown, and respects the per-creator cap", () => {
    const sameCreator = [row("S4", { creator: "tiny", score: 75, followers: 900 }), row("S5", { creator: "tiny", score: 74, followers: 900 })];
    const out = reserveSmallCreators(large, [...large, ...sameCreator, small[2]], { ...opts, maxPerCreator: 1 });
    expect(out.map((r) => r.id).sort()).toEqual(["L1", "L2", "L3", "L4", "S3", "S4"].sort());
  });

  it("keeps at least one small-account slot even for few examples, and leaves context posts alone", () => {
    const context = row("D1", { score: 99, followers: 1_000_000, cls: "discussion" });
    const out = reserveSmallCreators([large[0], large[1], context], [large[0], large[1], context, small[0]], { ...opts, exampleSlots: 2 });
    expect(out.map((r) => r.id)).toEqual(["L1", "S1", "D1"]);
  });
});

describe("evidence mix", () => {
  const modes: [ResearchMode, number, number, number][] = [
    ["discover_content", 12, 6, 6],
    ["general", 12, 6, 6],
    ["creator_scan", 12, 6, 6],
    ["trend_scan", 8, 10, 4],
    ["audience_voice", 6, 4, 14],
    ["post_investigation", 6, 3, 4],
  ];
  it.each(modes)("%s at standard depth", (mode, examples, emerging, context) => {
    expect(evidenceMixFor(mode, "standard", 2)).toEqual({ examples, emerging, context, maxPerCreator: 2 });
  });
  it("scales proven examples by depth", () => {
    expect(evidenceMixFor("discover_content", "quick", 2).examples).toBe(8);
    expect(evidenceMixFor("discover_content", "deep", 2).examples).toBe(17);
    expect(evidenceMixFor("trend_scan", "deep", 3)).toEqual({ examples: 11, emerging: 10, context: 4, maxPerCreator: 3 });
    expect(evidenceMixFor("post_investigation", "quick", 2).examples).toBe(4);
  });
});

describe("reports written by code", () => {
  const setAside = summarizeSetAside(
    [
      { role: "rejected", rejectReason: "off_topic:gardening seeds", relevance: 0.1, classification: null },
      { role: "rejected", rejectReason: "off_topic:gardening seeds", relevance: 0.1, classification: null },
      { role: "rejected", rejectReason: "off_topic", relevance: 0.2, classification: null },
      { role: "rejected", rejectReason: "low_reach", relevance: 0.8, classification: "unqualified" },
      { role: "rejected", rejectReason: "no_text", relevance: null, classification: null },
      { role: "discussion", rejectReason: null, relevance: 0.4, classification: "discussion" },
    ],
    0.6,
  );

  it("counts what was set aside", () => {
    expect(setAside).toEqual({ offTopic: 3, offTopicKinds: ["gardening seeds"], lowReach: 1, noText: 1, unavailable: 0, looselyRelated: 1 });
  });

  it("the no-evidence report is honest, partial in tone and asks better questions", () => {
    const report = noEvidenceReport({
      question: "What works for technical SEO?",
      brief,
      attempts: ["Technical SEO walkthroughs that took off", "Posts that got 300% more reach"],
      setAside,
      limitations: [stopSentence("diminishing_returns") ?? ""],
      window: { from: "2026-11-10", to: "2026-12-10" },
      now: NOW,
    });
    expect(ReportSchema.safeParse(report).success).toBe(true);
    expect(report.headline).toBe(NO_EVIDENCE_HEADLINE);
    expect(report.confidence).toBe("limited");
    expect(report.evidence).toHaveLength(0);
    expect(report.answer).toContain("Technical SEO walkthroughs that took off");
    expect(report.answer).not.toContain("300%");
    expect(report.answer).toContain("3 posts were about something else (for example gardening seeds)");
    expect(report.answer).toContain("1 post had too little reach");
    expect(report.followups.length).toBeGreaterThanOrEqual(2);
    expect(report.followups.length).toBeLessThanOrEqual(3);
    expect(report.limitations).toContain(SAMPLES_NOTE);
  });

  it("never uses internal or banned words", () => {
    const evidence = [ev("P1", { handle: "alpha" }), ev("P2", { role: "emerging", handle: "riser" }), ev("P3", { role: "discussion", handle: "chatter" })];
    const texts: string[] = [];
    texts.push(
      customerText(
        noEvidenceReport({ question: "What works for technical SEO?", brief, attempts: ["Walkthroughs that took off"], setAside, limitations: [], window: { from: "2026-11-10", to: "2026-12-10" }, now: NOW }),
      ),
    );
    texts.push(
      customerText(
        codeReport({
          question: "What works?",
          brief,
          mode: "discover_content",
          evidence,
          investigatedAlias: null,
          confidence: "limited",
          limitations: [],
          window: { from: "2026-11-10", to: "2026-12-10" },
          now: NOW,
        }),
      ),
    );
    const investigated = ev("P1", { classification: "unqualified", role: "discussion" });
    const parts = summaryFromEvidence({ question: "Why did this post work?", brief: null, mode: "post_investigation", evidence: [investigated, evidence[1]], investigatedAlias: "P1" });
    texts.push(parts.headline, parts.answer, ...parts.key_findings.flatMap((k) => [k.title, k.detail]));
    for (const reason of ["round_limit", "collection_ceiling", "diminishing_returns", "time_limit", "refine_failed", "relevance_unavailable", "no_new_approach", "free text from the strategist"]) {
      texts.push(
        ...codeCaveats({ mode: "discover_content", proven: 1, targetExamples: 6, awaitingComparison: 2, withoutNumbers: 3, sufficient: false, stopReason: reason, gaps: ["1 proven example so far; aiming for 6."] }),
      );
    }
    texts.push(...codeCaveats({ mode: "trend_scan", proven: 0, targetExamples: 6, awaitingComparison: 1, withoutNumbers: 1, sufficient: false, stopReason: null, gaps: [] }));
    texts.push(WRITING_INCOMPLETE, NO_EVIDENCE_HEADLINE, SAMPLES_NOTE);
    for (const text of texts) expect(text).not.toMatch(BANNED);
  });

  it("caveats say what is missing in plain words", () => {
    const caveats = codeCaveats({ mode: "discover_content", proven: 1, targetExamples: 6, awaitingComparison: 2, withoutNumbers: 1, sufficient: false, stopReason: "round_limit", gaps: [] });
    expect(caveats).toContain("We found 1 proven example (Breakout or High performer), fewer than the 6 we aim for, so treat the patterns as indicative.");
    expect(caveats).toContain("2 promising posts could not be compared with their creators' usual results, so they are not counted as proven.");
    expect(caveats).toContain("1 relevant post had no visible view counts, so it is used as context only.");
    expect(caveats).toContain(SAMPLES_NOTE);
    expect(caveats).toContain(stopSentence("round_limit"));
    expect(stopSentence("some free text the strategist wrote")).toBe("We stopped searching once further rounds looked unlikely to add much.");
  });

  it("a code-written report leads with proven examples and admits the writing was incomplete", () => {
    const evidence = [ev("P1", { role: "discussion", handle: "chatter" }), ev("P2", { handle: "alpha" })];
    const report = codeReport({
      question: "What works?",
      brief,
      mode: "discover_content",
      evidence,
      investigatedAlias: null,
      confidence: "limited",
      limitations: [SAMPLES_NOTE],
      window: { from: "2026-11-10", to: "2026-12-10" },
      now: NOW,
    });
    expect(ReportSchema.safeParse(report).success).toBe(true);
    expect(report.limitations).toContain(WRITING_INCOMPLETE);
    expect(report.answer.indexOf("[P2]")).toBeLessThan(report.answer.indexOf("[P1]"));
    expect(report.creators.map((c) => c.handle)).toEqual(["alpha"]);
  });
});
