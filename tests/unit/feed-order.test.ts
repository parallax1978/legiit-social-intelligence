/**
 * Pure rules of the dashboard data: ordering (unseen first, freshness-weighted score, recency),
 * variety (per-topic until every topic is represented, per-creator standouts), caps, briefing
 * filtering, the homepage selection, cursors and topic input classification. No database.
 */
import { describe, expect, it } from "vitest";
import { afterCursorFilter, decodeFeedCursor, encodeFeedCursor } from "@/lib/feed/listing";
import { decodeTopicCursor, encodeTopicCursor, homepageWorthy, latestTime, publicFinding, selectHomepageExamples, shortDescription } from "@/lib/feed/public";
import { applyState, isSeen, NEW_FOR_MS, type FindingState } from "@/lib/feed/state";
import {
  arrangeFindings,
  arrangeGroups,
  compareForFeed,
  feedWeight,
  filterBrief,
  freshnessWeight,
  GROUP_CAPS,
  newestConfirmation,
} from "@/lib/feed/today";
import { classifyTopicInput, topicStatusOf } from "@/lib/feed/topics";
import type { DailyBriefContent, Finding, FindingBody, FindingKind } from "@/lib/feed/types";
import type { EvidenceItem } from "@/lib/research/types";

const NOW = new Date("2026-12-10T12:00:00.000Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

let counter = 0;
function uuid(n: number): string {
  return `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
}

function evidence(over: Partial<EvidenceItem> = {}): EvidenceItem {
  counter++;
  return {
    alias: "P1",
    post_id: uuid(10_000 + counter),
    platform: "x",
    platform_post_id: String(1_900_000_000_000_000_000n + BigInt(counter)),
    url: "https://x.com/someone/status/1",
    handle: `creator${counter}`,
    display_name: null,
    followers: 4_000,
    text: "A clear, specific post about the subject that is long enough to show.",
    post_type: "original",
    media_type: "none",
    posted_at: new Date(NOW.getTime() - 10 * HOUR).toISOString(),
    observed_at: new Date(NOW.getTime() - HOUR).toISOString(),
    metrics: { views: 50_000, likes: 900, replies: 40, reposts: 30, quotes: 5, bookmarks: 60 },
    classification: "high_performer",
    score: 70,
    performance: "50,000 views.",
    facts: {
      age_hours: 10,
      engagement_rate: 0.02,
      follower_reach: 12.5,
      baseline_median_views: null,
      baseline_sample: null,
      baseline_reliability: null,
      outlier_ratio: null,
      niche_percentile: null,
      observed_velocity: null,
      observation_count: 1,
    },
    flags: {
      typical_for_account: false,
      large_account_unverified: false,
      still_growing: false,
      exceptional: false,
      small_account: true,
      views_unavailable: false,
      weak_engagement: false,
    },
    relevance: 0.9,
    role: "example",
    analysis: null,
    evidence_kind: "provider_reported",
    ...over,
  };
}

function bodyFor(kind: FindingKind, items: EvidenceItem[], handle = "watched"): FindingBody {
  switch (kind) {
    case "standout_post":
      return { kind, takeaway: "Why it matters", evidence: items };
    case "emerging_topic":
    case "trend":
      return { kind, description: "Description", basis: "Basis", evidence: items };
    case "pattern":
      return { kind, pattern_kind: "hook", observed: "Observed", interpretation: "Interpretation", evidence: items };
    case "audience_voice":
      return { kind, voice_kind: "question", insight: "Insight", evidence: items };
    case "debate":
      return { kind, positions: ["Yes", "No"], evidence: items };
    case "opportunity":
      return { kind, topic: "Topic", hook: "Hook", format: "Thread", audience: "Founders", why: "Why", original_angle: "Angle", evidence: items };
    case "creator_to_watch":
      return { kind, handle, display_name: null, followers: 3_000, why: "Why", stats: { breakouts: 1, posts_measured: 9, median_views: 800, best_views: 9_000 }, evidence: items };
  }
}

type Spec = {
  kind?: FindingKind;
  topic?: string;
  score?: number;
  confirmedHoursAgo?: number;
  seen?: boolean;
  handle?: string;
  postId?: string;
  ev?: Partial<EvidenceItem>;
  level?: "signal" | "demonstrated";
};

function finding(spec: Spec = {}): Finding {
  counter++;
  const kind = spec.kind ?? "standout_post";
  const item = evidence({ ...(spec.handle ? { handle: spec.handle } : {}), ...(spec.postId ? { platform_post_id: spec.postId } : {}), ...spec.ev });
  const topic = spec.topic ?? "t1";
  const confirmed = new Date(NOW.getTime() - (spec.confirmedHoursAgo ?? 1) * HOUR).toISOString();
  return {
    id: uuid(counter),
    kind,
    topic: { id: topic, slug: topic, name: `Topic ${topic}` },
    title: `Finding ${counter}`,
    summary: "Summary",
    body: bodyFor(kind, [item], spec.handle ?? `watched${counter}`),
    evidenceLevel: spec.level ?? "demonstrated",
    independentCreators: 1,
    evidenceCount: 1,
    score: spec.score ?? 50,
    firstSeenAt: confirmed,
    lastConfirmedAt: confirmed,
    ...(spec.seen === undefined ? {} : { seen: spec.seen }),
  };
}

describe("freshness", () => {
  it("keeps full weight for a day, then falls to half by the end of the kind's validity", () => {
    const at = (kind: FindingKind, hoursAgo: number) => freshnessWeight({ kind, lastConfirmedAt: new Date(NOW.getTime() - hoursAgo * HOUR).toISOString() }, NOW);
    expect(at("trend", 0)).toBe(1);
    expect(at("trend", 24)).toBe(1);
    // trend: valid 14 days → halfway between day 1 and day 14 is day 7.5
    expect(at("trend", 7.5 * 24)).toBeCloseTo(0.75, 6);
    expect(at("trend", 14 * 24)).toBe(0.5);
    expect(at("trend", 40 * 24)).toBe(0.5);
    // emerging subjects are valid 5 days: at day 3 the weight is 0.75
    expect(at("emerging_topic", 3 * 24)).toBeCloseTo(0.75, 6);
    expect(at("pattern", 3 * 24)).toBeGreaterThan(at("emerging_topic", 3 * 24));
  });

  it("weights the score, never below zero", () => {
    expect(feedWeight({ kind: "trend", score: 80, lastConfirmedAt: new Date(NOW.getTime() - 14 * DAY).toISOString() }, NOW)).toBe(40);
    expect(feedWeight({ kind: "trend", score: -5, lastConfirmedAt: NOW.toISOString() }, NOW)).toBe(0);
  });
});

describe("ordering inside a group", () => {
  it("puts unseen before seen whatever the score", () => {
    const strongSeen = finding({ score: 95, seen: true });
    const weakNew = finding({ score: 10, seen: false });
    expect([strongSeen, weakNew].sort(compareForFeed(NOW)).map((f) => f.id)).toEqual([weakNew.id, strongSeen.id]);
  });

  it("orders by score weighted by freshness, ties by the most recent confirmation", () => {
    const oldStrong = finding({ kind: "trend", score: 80, confirmedHoursAgo: 13 * 24 });
    const freshWeaker = finding({ kind: "trend", score: 50, confirmedHoursAgo: 2 });
    const tieOlder = finding({ kind: "trend", score: 30, confirmedHoursAgo: 10 });
    const tieNewer = finding({ kind: "trend", score: 30, confirmedHoursAgo: 3 });
    const sorted = [oldStrong, tieOlder, freshWeaker, tieNewer].sort(compareForFeed(NOW)).map((f) => f.id);
    expect(sorted).toEqual([freshWeaker.id, oldStrong.id, tieNewer.id, tieOlder.id]);
  });
});

describe("variety and caps", () => {
  it("allows two per topic until every topic is represented, then lifts the limit", () => {
    const a = [95, 94, 93, 92, 91].map((score) => finding({ kind: "pattern", topic: "a", score }));
    const b = [40, 39].map((score) => finding({ kind: "pattern", topic: "b", score }));
    const c = finding({ kind: "pattern", topic: "c", score: 5 });
    const chosen = arrangeFindings([...a, ...b, c], { cap: 6, now: NOW });
    expect(chosen).toHaveLength(6);
    expect(chosen.map((f) => f.id)).toEqual([a[0].id, a[1].id, a[2].id, b[0].id, b[1].id, c.id]);
  });

  it("fills the group from one topic when it is the only one", () => {
    const only = Array.from({ length: 9 }, (_, i) => finding({ kind: "pattern", topic: "solo", score: 90 - i }));
    expect(arrangeFindings(only, { cap: 5, now: NOW })).toHaveLength(5);
  });

  it("keeps at most two standouts by one creator, always", () => {
    const x = [99, 98, 97, 96].map((score) => finding({ score, handle: "Xavier" }));
    const y = [60, 59, 58].map((score) => finding({ score, handle: "yasmin" }));
    const z = finding({ score: 10, handle: "zed" });
    const chosen = arrangeFindings([...x, ...y, z], { cap: 6, now: NOW, perCreator: 2 });
    const handles = chosen.map((f) => (f.body.kind === "standout_post" ? f.body.evidence[0].handle.toLowerCase() : ""));
    expect(chosen).toHaveLength(5);
    expect(handles.filter((h) => h === "xavier")).toHaveLength(2);
    expect(handles.filter((h) => h === "yasmin")).toHaveLength(2);
    expect(handles).toContain("zed");
  });

  it("shows the same post or the same creator only once", () => {
    const one = finding({ topic: "a", score: 80, postId: "1900000000000000999" });
    const again = finding({ topic: "b", score: 70, postId: "1900000000000000999" });
    const c1 = finding({ kind: "creator_to_watch", topic: "a", handle: "@Same", score: 60 });
    const c2 = finding({ kind: "creator_to_watch", topic: "b", handle: "same", score: 50 });
    expect(arrangeFindings([one, again], { cap: 6, now: NOW }).map((f) => f.id)).toEqual([one.id]);
    expect(arrangeFindings([c1, c2], { cap: 4, now: NOW }).map((f) => f.id)).toEqual([c1.id]);
  });

  it("returns the chosen items in feed order, unseen first", () => {
    const seenA = finding({ kind: "pattern", topic: "a", score: 99, seen: true });
    const newA = finding({ kind: "pattern", topic: "a", score: 20, seen: false });
    const newB = finding({ kind: "pattern", topic: "b", score: 30, seen: false });
    expect(arrangeFindings([seenA, newA, newB], { cap: 5, now: NOW }).map((f) => f.id)).toEqual([newB.id, newA.id, seenA.id]);
  });

  it("splits kinds into the six groups with their caps", () => {
    const kinds: FindingKind[] = ["standout_post", "emerging_topic", "trend", "pattern", "audience_voice", "debate", "opportunity", "creator_to_watch"];
    const all = kinds.flatMap((kind) => Array.from({ length: 10 }, (_, i) => finding({ kind, score: 50 + i })));
    const groups = arrangeGroups(all, NOW);
    expect(groups.standouts).toHaveLength(GROUP_CAPS.standouts);
    expect(groups.momentum).toHaveLength(6);
    expect(groups.patterns).toHaveLength(5);
    expect(groups.voices).toHaveLength(6);
    expect(groups.opportunities).toHaveLength(5);
    expect(groups.creators).toHaveLength(4);
    expect(groups.momentum.every((f) => f.kind === "emerging_topic" || f.kind === "trend")).toBe(true);
    expect(groups.voices.every((f) => f.kind === "audience_voice" || f.kind === "debate")).toBe(true);
    expect(groups.standouts.every((f) => f.kind === "standout_post")).toBe(true);
    expect(groups.creators.every((f) => f.kind === "creator_to_watch")).toBe(true);
    const newest = all.reduce((a, b) => (Date.parse(a.lastConfirmedAt) >= Date.parse(b.lastConfirmedAt) ? a : b));
    expect(newestConfirmation(groups)).toBe(newest.lastConfirmedAt);
    expect(newestConfirmation(arrangeGroups([], NOW))).toBeNull();
  });
});

describe("customer state", () => {
  it("counts a finding as new for its first day on the customer's screen", () => {
    expect(isSeen(null, NOW)).toBe(false);
    expect(isSeen(new Date(NOW.getTime() - NEW_FOR_MS + 60_000), NOW)).toBe(false);
    expect(isSeen(new Date(NOW.getTime() - NEW_FOR_MS), NOW)).toBe(true);
  });

  it("attaches seen and saved, and leaves dismissed findings out when asked", () => {
    const [a, b, c] = [finding(), finding(), finding()];
    const states = new Map<string, FindingState>([
      [a.id, { seenAt: new Date(NOW.getTime() - 2 * DAY), dismissed: false, saved: true }],
      [b.id, { seenAt: null, dismissed: true, saved: false }],
    ]);
    const out = applyState([a, b, c], states, NOW, { dropDismissed: true });
    expect(out.map((f) => [f.id, f.seen, f.saved])).toEqual([
      [a.id, true, true],
      [c.id, false, false],
    ]);
    expect(applyState([b], states, NOW, { dropDismissed: false })).toHaveLength(1);
  });
});

describe("briefing filter", () => {
  const content: DailyBriefContent = {
    headline: "Short hooks are winning this week.",
    know: [
      { finding_id: "keep-1", line: "A" },
      { finding_id: "gone-1", line: "B" },
    ],
    create: [
      { title: "Idea 1", idea: "I", hook: "H", format: "Thread", finding_ids: ["gone-1", "keep-2"] },
      { title: "Idea 2", idea: "I", hook: "H", format: "Post", finding_ids: ["gone-2"] },
    ],
  };

  it("drops lines and ideas about findings the customer may no longer see", () => {
    const out = filterBrief(content, (id) => id.startsWith("keep"));
    expect(out).toEqual({
      headline: content.headline,
      know: [{ finding_id: "keep-1", line: "A" }],
      create: [{ title: "Idea 1", idea: "I", hook: "H", format: "Thread", finding_ids: ["keep-2"] }],
    });
  });

  it("is empty when nothing is left", () => {
    expect(filterBrief(content, () => false)).toBeNull();
  });
});

describe("homepage selection", () => {
  it("keeps only proven, well-measured standouts with enough text", () => {
    const good = finding({ score: 80 });
    const fewViews = finding({ ev: { metrics: { views: 9_000, likes: 10, replies: 1, reposts: 1, quotes: 0, bookmarks: 0 } } });
    const noViews = finding({ ev: { metrics: { views: null, likes: 10, replies: 1, reposts: 1, quotes: 0, bookmarks: 0 } } });
    const emerging = finding({ ev: { classification: "emerging", role: "emerging" } });
    const typical = finding({ ev: { role: "discussion" } });
    const short = finding({ ev: { text: "Too short." } });
    const notStandout = finding({ kind: "trend" });
    expect([good, fewViews, noViews, emerging, typical, short, notStandout].map(homepageWorthy)).toEqual([true, false, false, false, false, false, false]);
    expect(selectHomepageExamples([fewViews, noViews, emerging, typical, short, notStandout])).toEqual([]);
  });

  it("shows the newest first, one per creator, two per topic, six at most", () => {
    const posted = (hoursAgo: number) => new Date(NOW.getTime() - hoursAgo * HOUR).toISOString();
    const a1 = finding({ topic: "a", handle: "ann", ev: { posted_at: posted(1) } });
    const a2 = finding({ topic: "a", handle: "ann", ev: { posted_at: posted(2) } }); // same creator
    const a3 = finding({ topic: "a", handle: "bob", ev: { posted_at: posted(3) } });
    const a4 = finding({ topic: "a", handle: "cat", ev: { posted_at: posted(4) } }); // third in topic a
    const others = [5, 6, 7, 8, 9].map((h, i) => finding({ topic: `t${i}`, handle: `p${i}`, ev: { posted_at: posted(h) } }));
    const chosen = selectHomepageExamples([a4, others[2], a2, a1, ...others, a3]);
    expect(chosen.map((f) => f.id)).toEqual([a1.id, a3.id, others[0].id, others[1].id, others[2].id, others[3].id]);
    expect(selectHomepageExamples([a1, a3], 1).map((f) => f.id)).toEqual([a1.id]);
    // A limit that is not a number never lifts the cap of six.
    expect(selectHomepageExamples([a4, others[2], a2, a1, ...others, a3], Number.NaN).map((f) => f.id)).toEqual(chosen.map((f) => f.id));
  });

  it("never passes per-customer fields to public pages", () => {
    const shared = publicFinding({ ...finding(), seen: true, saved: true });
    expect("seen" in shared).toBe(false);
    expect("saved" in shared).toBe(false);
  });
});

describe("cursors and small helpers", () => {
  it("round-trips feed cursors and refuses anything else", () => {
    const cursor = { t: "2026-12-10T11:00:00.123456+00:00", s: 61.5, i: uuid(77) };
    expect(decodeFeedCursor(encodeFeedCursor(cursor))).toEqual(cursor);
    expect(decodeFeedCursor("not-a-cursor")).toBeNull();
    expect(decodeFeedCursor(Buffer.from(JSON.stringify({ v: 1, t: "x),id.gt.(", s: 1, i: uuid(1) })).toString("base64url"))).toBeNull();
    expect(decodeFeedCursor(Buffer.from(JSON.stringify({ v: 1, t: cursor.t, s: 1, i: "1,2" })).toString("base64url"))).toBeNull();
    expect(afterCursorFilter(cursor)).toBe(
      `last_confirmed_at.lt."${cursor.t}",and(last_confirmed_at.eq."${cursor.t}",score.lt.61.5),and(last_confirmed_at.eq."${cursor.t}",score.eq.61.5,id.gt.${cursor.i})`,
    );
  });

  it("round-trips topic directory cursors", () => {
    expect(decodeTopicCursor(encodeTopicCursor("email-marketing"))).toBe("email-marketing");
    expect(decodeTopicCursor(Buffer.from(JSON.stringify({ v: 1, s: "Bad Slug" })).toString("base64url"))).toBeNull();
    expect(decodeTopicCursor("%%%")).toBeNull();
  });

  it("tells a short subject from a description", () => {
    expect(classifyTopicInput("  Email   marketing ")).toEqual({ kind: "subject", text: "Email marketing" });
    expect(classifyTopicInput("one two three four five six")).toEqual({ kind: "subject", text: "one two three four five six" });
    expect(classifyTopicInput("one two three four five six seven").kind).toBe("description");
    expect(classifyTopicInput("x".repeat(61)).kind).toBe("description");
    expect(classifyTopicInput("  ?!  ")).toEqual({ kind: "empty" });
    expect(classifyTopicInput(42)).toEqual({ kind: "empty" });
  });

  it("reads topic progress", () => {
    expect(topicStatusOf(3, true)).toBe("ready");
    expect(topicStatusOf(0, true)).toBe("researching");
    expect(topicStatusOf(0, false)).toBe("queued");
  });

  it("shortens descriptions at a word and finds the latest time", () => {
    expect(shortDescription(null)).toBeNull();
    expect(shortDescription("Short.")).toBe("Short.");
    const long = shortDescription("word ".repeat(80));
    expect(long && long.length <= 200 && long.endsWith("…")).toBe(true);
    expect(latestTime([null, "2026-12-01T00:00:00Z", "nonsense", "2026-12-03T00:00:00Z"])).toBe("2026-12-03T00:00:00Z");
    expect(latestTime([])).toBeNull();
  });
});
