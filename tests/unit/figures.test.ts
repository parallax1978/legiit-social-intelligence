import { describe, expect, it } from "vitest";
import {
  addStatsSupport,
  addTextSupport,
  checkFields,
  checkFigures,
  describeUnsupported,
  emptySupport,
  findFigures,
  removeUnsupported,
  supportFromEvidence,
} from "@/lib/research/figures";
import type { EvidenceItem } from "@/lib/research/types";

function evidence(over: Partial<EvidenceItem> = {}): EvidenceItem {
  return {
    alias: "P1",
    post_id: "00000000-0000-4000-8000-000000000001",
    platform: "x",
    platform_post_id: "1990000000000000001",
    url: "https://x.com/someone/status/1990000000000000001",
    handle: "someone",
    display_name: "Someone",
    followers: 8200,
    text: "I audited 37 sites this year. The pattern that cost them 40% of their traffic:",
    post_type: "original",
    media_type: "none",
    posted_at: "2026-12-01T10:00:00.000Z",
    observed_at: "2026-12-10T10:00:00.000Z",
    metrics: { views: 412_300, likes: 3_840, replies: 212, reposts: 610, quotes: 44, bookmarks: 2_950 },
    classification: "verified_outlier",
    score: 91,
    performance: "412K views, 31× this account's usual.",
    facts: {
      age_hours: 216,
      engagement_rate: 0.0186,
      follower_reach: 50.3,
      baseline_median_views: 13_300,
      baseline_sample: 14,
      baseline_reliability: "reliable",
      outlier_ratio: 31,
      niche_percentile: 0.97,
      observed_velocity: null,
      observation_count: 2,
    },
    flags: {
      typical_for_account: false,
      large_account_unverified: false,
      still_growing: false,
      exceptional: true,
      small_account: true,
      views_unavailable: false,
      weak_engagement: false,
    },
    relevance: 0.93,
    role: "example",
    analysis: null,
    evidence_kind: "provider_reported",
    ...over,
  };
}

describe("findFigures", () => {
  it("finds percentages, multipliers, magnitudes, large numbers and metric counts", () => {
    const text = "It reached 412K views, 31x the usual, with a 1.9% engagement rate, 3,840 likes and 212 replies. Another had 250000.";
    const found = findFigures(text).map((f) => [f.kind, f.raw, f.value]);
    expect(found).toEqual([
      ["amount", "412K", 412_000],
      ["multiplier", "31x", 31],
      ["percent", "1.9%", 1.9],
      ["amount", "3,840", 3840],
      ["amount", "212", 212],
      ["amount", "250000", 250_000],
    ]);
  });

  it("reads written-out scales and alternative multiplier forms", () => {
    const found = findFigures("About 3 million impressions, 4.5× more, 10 times the replies, a 5-fold jump and 12 percent growth.");
    expect(found.map((f) => [f.kind, f.value])).toEqual([
      ["amount", 3_000_000],
      ["multiplier", 4.5],
      ["multiplier", 10],
      ["multiplier", 5],
      ["percent", 12],
    ]);
  });

  it("ignores references, small counting numbers, years, times and list numbers", () => {
    const text =
      "1. Three of the 6 posts [P3] [P12] open with a question. In 2026 the top 10 creators posted 5 hooks over 7 days at 9:30 am. See P4 and F2. Version 2.1 of the 30-day plan.";
    expect(findFigures(text)).toEqual([]);
  });

  it("treats a small number as a figure only when a metric word follows", () => {
    expect(findFigures("Only 11 views after a week.").map((f) => f.value)).toEqual([11]);
    expect(findFigures("It got 78 total views.").map((f) => f.value)).toEqual([78]);
    expect(findFigures("We reviewed 11 posts.")).toEqual([]);
  });

  it("keeps the rounding grain of the way a number was written", () => {
    const [a, b, c] = findFigures("1.2M views, 45K likes and 12,431 replies");
    expect(a.grain).toBe(100_000);
    expect(b.grain).toBe(1000);
    expect(c.grain).toBe(1);
  });

  it("handles empty input", () => {
    expect(findFigures("")).toEqual([]);
  });
});

describe("checkFigures", () => {
  const support = supportFromEvidence([evidence()]);

  it("accepts measured numbers, rounded the way a person would write them", () => {
    const text = "The post reached 412K views — about 31x this account's usual 13.3K — with 3,840 likes and 212 replies [P1].";
    expect(checkFigures(text, support)).toMatchObject({ ok: true, figures: 5 });
  });

  it("accepts calculated facts: engagement rate, percentile and follower reach", () => {
    expect(checkFigures("A 1.9% engagement rate, in the top 3% for this subject, at 50x its follower count.", support).ok).toBe(true);
  });

  it("accepts numbers quoted from the post's own text", () => {
    expect(checkFigures("The hook cites a 40% traffic loss.", support).ok).toBe(true);
  });

  it("rejects invented statistics", () => {
    const check = checkFigures("Posts with this hook get 3x more replies and 80% of top posts use it, averaging 45K views.", support);
    expect(check.ok).toBe(false);
    expect(check.unsupported.map((f) => f.raw)).toEqual(["3x", "80%", "45K"]);
  });

  it("does not let a number of one kind support another kind", () => {
    // 31 is a measured multiplier, not a percentage or a view count.
    expect(checkFigures("31% of the audience", support).ok).toBe(false);
    expect(checkFigures("31 views", support).ok).toBe(false);
  });

  it("does not accept a figure that is merely close in magnitude", () => {
    expect(checkFigures("around 500K views", support).ok).toBe(false);
    expect(checkFigures("around 400K views", support).ok).toBe(true); // within rounding of 412,300
  });

  it("uses numbers from the customer's question and code-computed statistics when given", () => {
    const s = addStatsSupport(addTextSupport(emptySupport(), "posts over 10k views from accounts under 5,000 followers"), {
      median_views: 2400,
      breakout_share: 0.25,
      best_ratio: 12.4,
      handle: "someone",
      missing: null,
    });
    expect(checkFigures("Looking for posts above 10K views from accounts under 5,000 followers.", s).ok).toBe(true);
    expect(checkFigures("A median of 2.4K views; 25% of posts broke out, the best at 12x.", s).ok).toBe(true);
    expect(checkFigures("A median of 9K views.", s).ok).toBe(false);
  });

  it("treats unknown metrics as no support, never as zero", () => {
    const s = supportFromEvidence([evidence({ metrics: { views: null, likes: 12, replies: null, reposts: null, quotes: null, bookmarks: null } })]);
    expect(checkFigures("0 views", s).ok).toBe(false);
  });
});

describe("removeUnsupported", () => {
  const support = supportFromEvidence([evidence()]);

  it("removes only the sentences that carry unsupported figures and keeps paragraphs", () => {
    const text = [
      "Audit-style openers are working [P1]. Posts like this get 3x more replies on average. The strongest example reached 412K views.",
      "",
      "80% of top creators use this format. Specific numbers in the first line make the claim concrete.",
    ].join("\n");
    const result = removeUnsupported(text, support);
    expect(result.removed).toBe(2);
    expect(result.text).toBe(
      ["Audit-style openers are working [P1]. The strongest example reached 412K views.", "", "Specific numbers in the first line make the claim concrete."].join("\n"),
    );
  });

  it("returns the text untouched when everything is supported", () => {
    const text = "It reached 412K views. Nothing else to add.";
    expect(removeUnsupported(text, support)).toEqual({ text, removed: 0 });
  });

  it("can remove everything", () => {
    expect(removeUnsupported("This gets 90% more reach.", support)).toEqual({ text: "", removed: 1 });
  });

  it("does not split a sentence at a decimal", () => {
    const result = removeUnsupported("It ran at 4.5x the usual. Solid.", support);
    expect(result).toEqual({ text: "Solid.", removed: 1 });
  });
});

describe("checkFields and describeUnsupported", () => {
  it("reports which fields are affected and names the figures once", () => {
    const support = supportFromEvidence([evidence()]);
    const check = checkFields({ headline: "What works", answer: "It doubles reach: 2x and 2x again.", detail: null, why: "70% do this." }, support);
    expect(check.ok).toBe(false);
    expect(check.fields).toEqual(["answer", "why"]);
    const line = describeUnsupported(check.unsupported);
    expect(line).toContain("2x, 70%");
    expect(line.match(/2x/g)?.length).toBe(1);
  });
});
