import { describe, expect, it } from "vitest";
import type { CreatorReport, CreatorStats } from "@/lib/creators/types";
import type { DraftContent, EvidenceItem, Report } from "@/lib/research/types";
import {
  MAX_ACTIVE_SHARES,
  SHARE_PATH,
  ShareSnapshotSchema,
  SnapshotError,
  buildCreatorReportSnapshot,
  buildDraftSnapshot,
  buildResearchSnapshot,
  draftShareTitle,
  isShareToken,
  parseSnapshot,
  shareUrl,
  snapshotHandles,
  stripMarkers,
  withdrawEvidence,
  type ShareSnapshot,
} from "@/lib/share/types";

/**
 * The snapshot builders are the privacy boundary of sharing: everything a visitor can ever see
 * comes out of them. These tests feed them sources that carry every kind of private data a real
 * source carries (and some smuggled into the shared parts) and check, by name, that none of it
 * comes out the other side.
 */

const MARK = "zq-private-marker-7f3c";
const USER_ID = "11111111-2222-4333-8444-555555555555";
const OTHER_ID = "66666666-7777-4888-8999-000000000000";
const SESSION_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const RUN_ID = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
const EMAIL = "owner-7f3c@example.test";
const NOW = new Date("2026-12-01T12:00:00.000Z");

function postUuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

function ev(n: number, handle: string, extra: Record<string, unknown> = {}): EvidenceItem {
  const item: EvidenceItem = {
    alias: `P${n}`,
    post_id: postUuid(n),
    platform: "x",
    platform_post_id: `18${String(n).padStart(17, "0")}`,
    url: `https://x.com/${handle}/status/18${String(n).padStart(17, "0")}`,
    handle,
    display_name: `Creator ${handle}`,
    followers: 12_000,
    text: `Post number ${n} about launches`,
    post_type: "original",
    media_type: "none",
    posted_at: "2026-11-20T10:00:00.000Z",
    observed_at: "2026-11-21T10:00:00.000Z",
    metrics: { views: 50_000, likes: 900, replies: 40, reposts: 60, quotes: 5, bookmarks: null },
    classification: "high_performer",
    score: 71,
    performance: "Reached 50,000 views, about four times this creator's usual results.",
    facts: {
      age_hours: 24,
      engagement_rate: 0.02,
      follower_reach: 4.1,
      baseline_median_views: 12_000,
      baseline_sample: 20,
      baseline_reliability: "reliable",
      outlier_ratio: 4.1,
      niche_percentile: null,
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
    relevance: 0.8,
    role: "example",
    analysis: { hook: "A bold claim", hook_type: "claim", format: "list", angle: "contrarian" },
    evidence_kind: "provider_reported",
  };
  // Extra keys model data that must never travel with a post (a smuggled id, an email).
  return { ...item, ...extra } as EvidenceItem;
}

function report(extra: Record<string, unknown> = {}): Report {
  const base: Report = {
    version: 1,
    headline: "Short how-to threads are carrying launches this month",
    answer: "Launch threads with a numbered promise did best [P1]. A second creator saw the same [P2], and so did a third (P3).",
    confidence: "moderate",
    key_findings: [
      { title: "Numbered promises", detail: "Threads that open with a number reached far more people [P1, P2].", evidence: ["P1", "P2"] },
      { title: "Second creator only", detail: "Only one post showed this [P2].", evidence: ["P2"] },
    ],
    patterns: [
      { name: "Numbered hook", kind: "hook", observed: "Opens with a number [P1]", interpretation: "Sets a clear expectation", evidence: ["P1", "P3"], independent_creators: 2, strength: "repeated" },
    ],
    trends: [{ name: "Launch threads", status: "emerging_signal", description: "More launch threads [P3]", basis: "Two posts this week", evidence: ["P3"], independent_creators: 1 }],
    audience: [{ insight: "People ask for templates [P2]", kind: "desire", evidence: ["P2"] }],
    debates: [{ topic: "Threads or videos", positions: ["Threads are faster [P1]", "Videos travel further"], evidence: ["P1"] }],
    opportunities: [
      {
        title: "A teardown thread",
        topic: "Launch teardown",
        hook: "Here is what 3 launches taught me",
        format: "thread",
        audience: "founders",
        why: "Numbered threads worked [P1]",
        original_angle: "Use your own launch numbers",
        evidence: ["P1"],
      },
    ],
    creators: [
      { handle: "alpha", why: "Consistent breakouts [P1]", evidence: ["P1"] },
      { handle: "beta", why: "A strong example [P2]", evidence: ["P2"] },
    ],
    limitations: ["We found few posts older than two weeks."],
    followups: [`What about ${MARK}?`, "Which formats work for video?"],
    evidence: [ev(1, "alpha"), ev(2, "beta"), ev(3, "gamma")],
    window: { from: "2026-11-01T00:00:00.000Z", to: "2026-12-01T00:00:00.000Z" },
    generated_at: "2026-12-01T11:00:00.000Z",
  };
  return { ...base, ...extra } as Report;
}

/** A research run as the database holds it: the report plus everything that must stay private. */
function richRun(r: Report = report()) {
  return {
    id: RUN_ID,
    sessionId: SESSION_ID,
    userId: USER_ID,
    email: EMAIL,
    question: `How do I launch ${MARK}?`,
    brief: { objective: `Find launch content for ${MARK}`, focus: `My agency ${MARK}` },
    messages: [{ role: "user", text: `Follow-up about ${MARK}` }],
    businessContext: `We sell ${MARK}`,
    progress: [{ key: "plan", label: `Planning ${MARK}`, status: "done" }],
    strategy: { notes: MARK },
    costUsd: 1.2345,
    report: r,
  };
}

function stats(): CreatorStats {
  return {
    window_days: 30,
    posts_read: 40,
    posts_measured: 30,
    posts_settled: 25,
    posts_without_views: 2,
    originals_share: 0.8,
    median_views: 9000,
    best_views: 120_000,
    median_engagement_rate: 0.015,
    breakout_count: 2,
    high_performer_count: 3,
    emerging_count: 1,
    posts_per_week: 4.5,
    consistency: 0.6,
    follower_count: 15_000,
    followers_observed_at: "2026-11-30T00:00:00.000Z",
    follower_change: null,
    follower_change_note: "Follower growth needs a second look on a later day.",
    reach_per_follower: 0.6,
    top_formats: [{ media_type: "image", count: 3 }],
    usual: { reliability: "reliable", sample_size: 25, median_views: 9000, window_days: 30, computed_at: "2026-11-30T00:00:00.000Z" },
  };
}

function creatorReport(extra: Record<string, unknown> = {}): CreatorReport {
  const base: CreatorReport = {
    version: 1,
    handle: "alpha",
    profile: { handle: "alpha", display_name: "Alpha", bio: "Builder", followers: 15_000, following: 300, followers_observed_at: "2026-11-30T00:00:00.000Z", url: "https://x.com/alpha" },
    grade: "B",
    score: 72,
    grade_reason: null,
    dimensions: [{ key: "standouts", label: "Standout posts", weight: 0.3, measured: true, value: 0.16, score: 80, explanation: "5 of 30 posts stood out." }],
    stats: { ...stats(), requested_by: USER_ID } as CreatorStats,
    top_posts: [ev(1, "alpha"), ev(4, "alpha")],
    assessment: {
      headline: "Strong at launch threads [P1]",
      summary: "Most reach comes from threads (P1, P4).",
      what_works: [{ observation: "Numbered threads [P4]", evidence: ["P4"] }],
      strengths: [{ point: "Clear hooks", evidence: ["P1"] }],
      improvements: [{ point: "Post more often", evidence: [] }],
      themes: ["launches"],
      recommendations: ["Keep the numbered format"],
    },
    limitations: ["Based on public posts we could read, not the account's private analytics."],
    observed_at: "2026-11-30T00:00:00.000Z",
    generated_at: "2026-11-30T01:00:00.000Z",
  };
  return { ...base, ...extra } as CreatorReport;
}

function draftContent(extra: Record<string, unknown> = {}): DraftContent {
  const base: DraftContent = {
    items: [
      { label: "Option 1", body: "Three launch lessons, in order [P1].", notes: "Post on Tuesday", evidence: ["P1"] },
      { label: "Option 2", body: "What nobody says about launches [P2]", notes: null, evidence: ["P2"] },
    ],
    rationale: "Built on numbered threads that did well [P1] and a template request [P2].",
    evidence: [ev(1, "alpha"), ev(2, "beta")],
  };
  return { ...base, ...extra } as DraftContent;
}

/** The private values no snapshot may ever contain, by name. */
const FORBIDDEN_VALUES: Record<string, string> = {
  marker: MARK,
  user_id: USER_ID,
  other_user_id: OTHER_ID,
  session_id: SESSION_ID,
  run_id: RUN_ID,
  email: EMAIL,
};

/** Private fields no snapshot may ever contain, at any depth, by name. */
const FORBIDDEN_KEYS = [
  "question",
  "messages",
  "brief",
  "focus",
  "businessContext",
  "business_context",
  "progress",
  "strategy",
  "costUsd",
  "cost_usd",
  "cost",
  "userId",
  "user_id",
  "requested_by",
  "requestedBy",
  "email",
  "requester_email",
  "sessionId",
  "session_id",
  "runId",
  "run_id",
  "request",
  "source",
  "followups",
];

function allKeys(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const v of value) allKeys(v, out);
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      out.add(k);
      allKeys(v, out);
    }
  }
  return out;
}

function expectNothingPrivate(snapshot: ShareSnapshot) {
  const json = JSON.stringify(snapshot);
  for (const [name, value] of Object.entries(FORBIDDEN_VALUES)) {
    expect(json.includes(value), `snapshot contains the ${name}`).toBe(false);
  }
  const keys = allKeys(snapshot);
  for (const key of FORBIDDEN_KEYS) expect(keys.has(key), `snapshot has a "${key}" field`).toBe(false);
  expect(ShareSnapshotSchema.safeParse(snapshot).success).toBe(true);
  expect(parseSnapshot(JSON.parse(json))).toEqual(snapshot);
}

describe("research snapshot", () => {
  it("keeps the report and nothing private", () => {
    const smuggled = report({
      question: `Smuggled ${MARK}`,
      user_id: USER_ID,
      session_id: SESSION_ID,
      cost_usd: 3,
      evidence: [ev(1, "alpha", { user_id: OTHER_ID, email: EMAIL }), ev(2, "beta"), ev(3, "gamma")],
      key_findings: [{ title: "Numbered promises", detail: "Reached far more people [P1].", evidence: ["P1"], brief: MARK }],
    });
    const snapshot = buildResearchSnapshot(richRun(smuggled), NOW);
    expectNothingPrivate(snapshot);
    expect(Object.keys(snapshot).sort()).toEqual(["kind", "report", "shared_at", "title", "version"]);
    expect(Object.keys(snapshot.report).sort()).toEqual(
      ["answer", "audience", "confidence", "creators", "debates", "evidence", "generated_at", "headline", "key_findings", "limitations", "opportunities", "patterns", "trends", "window"].sort(),
    );
    expect(snapshot.kind).toBe("research");
    expect(snapshot.title).toBe(smuggled.headline);
    expect(snapshot.shared_at).toBe(NOW.toISOString());
    expect(snapshot.report.evidence).toHaveLength(3);
    expect(snapshot.report.answer).toBe(smuggled.answer);
    expect(Object.keys(snapshot.report.evidence[0]).sort()).toEqual(Object.keys(ev(1, "alpha")).sort());
  });

  it("leaves out the suggested follow-up questions", () => {
    const snapshot = buildResearchSnapshot({ report: report() }, NOW);
    expect("followups" in snapshot.report).toBe(false);
    expect(JSON.stringify(snapshot)).not.toContain("Which formats work for video?");
  });

  it("refuses a report that cannot make a valid snapshot", () => {
    expect(() => buildResearchSnapshot({ report: report({ evidence: [ev(1, "alpha", { alias: "not-an-alias" })] }) }, NOW)).toThrow(SnapshotError);
    // A source that is not even shaped like a report is refused the same way.
    expect(() => buildResearchSnapshot({ report: report({ evidence: [{ alias: "P1" }] }) }, NOW)).toThrow(SnapshotError);
  });
});

describe("creator report snapshot", () => {
  it("keeps the stored report, titled @handle, and never who asked for it", () => {
    const source = {
      id: RUN_ID,
      requestedBy: USER_ID,
      requested_by: USER_ID,
      requester_email: EMAIL,
      costUsd: 0.5,
      handle: "alpha",
      report: creatorReport({ requested_by: USER_ID, requester_email: EMAIL }),
    };
    const snapshot = buildCreatorReportSnapshot(source, NOW);
    expectNothingPrivate(snapshot);
    expect(snapshot.kind).toBe("creator_report");
    expect(snapshot.title).toBe("@alpha");
    expect(snapshot.report.grade).toBe("B");
    expect(snapshot.report.top_posts.map((p) => p.alias)).toEqual(["P1", "P4"]);
    expect(snapshot.report.stats.median_views).toBe(9000);
  });
});

describe("draft snapshot", () => {
  it("keeps the content, titles it from its kind and platform, and never the request", () => {
    const source = {
      id: RUN_ID,
      userId: USER_ID,
      sessionId: SESSION_ID,
      title: `Thread about ${MARK}`,
      source: { request: `Write about ${MARK}`, session_id: SESSION_ID, run_id: RUN_ID },
      kind: "thread" as const,
      platform: "linkedin" as const,
      content: draftContent({ request: `Write about ${MARK}`, based_on: { session_id: SESSION_ID } }),
    };
    const snapshot = buildDraftSnapshot(source, NOW);
    expectNothingPrivate(snapshot);
    expect(snapshot.kind).toBe("draft");
    expect(snapshot.title).toBe("Thread for LinkedIn");
    expect(Object.keys(snapshot.draft).sort()).toEqual(["evidence", "items", "kind", "platform", "rationale"]);
    expect(snapshot.draft.items.map((i) => i.label)).toEqual(["Option 1", "Option 2"]);
    expect(snapshot.draft.items[0].notes).toBe("Post on Tuesday");
  });

  it("titles content for any platform by its kind alone", () => {
    expect(draftShareTitle("hooks", "any")).toBe("Hooks");
    expect(draftShareTitle("calendar", null)).toBe("Content calendar");
  });

  it("refuses content with no items", () => {
    expect(() => buildDraftSnapshot({ kind: "post", platform: "x", content: draftContent({ items: [] }) }, NOW)).toThrow(SnapshotError);
  });
});

describe("tokens and links", () => {
  it("accepts only long URL-safe tokens", () => {
    expect(isShareToken("abcdefghijklmnopqrstuv")).toBe(true);
    expect(isShareToken("A-_9".repeat(8))).toBe(true);
    expect(isShareToken("short")).toBe(false);
    expect(isShareToken("abcdefghijklmnopqrstu/")).toBe(false);
    expect(isShareToken("abcdefghijklmnopqrstu.v")).toBe(false);
    expect(isShareToken("a".repeat(65))).toBe(false);
    expect(isShareToken(42)).toBe(false);
  });

  it("builds the public link on the shared-page path", () => {
    expect(SHARE_PATH).toBe("/r");
    expect(shareUrl("https://intel.example.com/", "tok_123")).toBe("https://intel.example.com/r/tok_123");
    expect(MAX_ACTIVE_SHARES).toBe(50);
  });
});

describe("withdrawing evidence that left the library", () => {
  it("strips markers of withdrawn posts and nothing else", () => {
    const gone = new Set(["P2"]);
    expect(stripMarkers("Works well [P2].", gone)).toBe("Works well.");
    expect(stripMarkers("Works [P1, P2] and more", gone)).toBe("Works [P1] and more");
    expect(stripMarkers("Seen twice (P2; P3).", gone)).toBe("Seen twice (P3).");
    expect(stripMarkers("Both [P1][P2] agree", gone)).toBe("Both [P1] agree");
    expect(stripMarkers("As P2 shows, it works", gone)).toBe("As shows, it works");
    expect(stripMarkers("Untouched [P1]  text", gone)).toBe("Untouched [P1]  text");
    expect(stripMarkers("Line one [P2]\nLine two", gone)).toBe("Line one\nLine two");
    expect(stripMarkers("P12 is not P2", new Set(["P1"]))).toBe("P12 is not P2");
  });

  it("removes a withdrawn post from a research snapshot and keeps the text that rested on it", () => {
    const snapshot = buildResearchSnapshot({ report: report() }, NOW);
    const { snapshot: shown, withdrawn } = withdrawEvidence(snapshot, { postIds: new Set([postUuid(2)]), handles: new Set() });
    expect(withdrawn).toBe(1);
    if (shown.kind !== "research") throw new Error("kind changed");
    expect(shown.report.evidence.map((e) => e.alias)).toEqual(["P1", "P3"]);
    expect(shown.report.answer).toBe("Launch threads with a numbered promise did best [P1]. A second creator saw the same, and so did a third (P3).");
    expect(shown.report.key_findings[0]).toEqual({ title: "Numbered promises", detail: "Threads that open with a number reached far more people [P1].", evidence: ["P1"] });
    // A finding left without evidence is kept, without its dangling marker.
    expect(shown.report.key_findings[1]).toEqual({ title: "Second creator only", detail: "Only one post showed this.", evidence: [] });
    expect(shown.report.audience[0]).toEqual({ insight: "People ask for templates", kind: "desire", evidence: [] });
    expect(JSON.stringify(shown)).not.toMatch(/\bP2\b/);
    // The frozen original is not modified.
    expect(snapshot.report.evidence).toHaveLength(3);
  });

  it("drops a removed creator from the evidence and from the creators it names", () => {
    const snapshot = buildResearchSnapshot({ report: report() }, NOW);
    expect(snapshotHandles(snapshot).sort()).toEqual(["alpha", "beta", "gamma"]);
    const { snapshot: shown, withdrawn } = withdrawEvidence(snapshot, { postIds: new Set(), handles: new Set(["beta"]) });
    if (shown.kind !== "research") throw new Error("kind changed");
    expect(withdrawn).toBe(1);
    expect(shown.report.creators.map((c) => c.handle)).toEqual(["alpha"]);
    expect(JSON.stringify(shown)).not.toContain("beta");
  });

  it("withdraws from creator reports and drafts too", () => {
    const creator = buildCreatorReportSnapshot({ report: creatorReport() }, NOW);
    const c = withdrawEvidence(creator, { postIds: new Set([postUuid(4)]), handles: new Set() });
    if (c.snapshot.kind !== "creator_report") throw new Error("kind changed");
    expect(c.withdrawn).toBe(1);
    expect(c.snapshot.report.top_posts.map((p) => p.alias)).toEqual(["P1"]);
    expect(c.snapshot.report.assessment?.summary).toBe("Most reach comes from threads (P1).");
    // A "what works" claim must cite a post: the one resting only on the withdrawn post is dropped,
    // the strength that cites a post still shown stays.
    expect(c.snapshot.report.assessment?.what_works).toEqual([]);
    expect(c.snapshot.report.assessment?.strengths).toEqual([{ point: "Clear hooks", evidence: ["P1"] }]);
    expect(parseSnapshot(JSON.parse(JSON.stringify(c.snapshot)))).not.toBeNull();

    const draft = buildDraftSnapshot({ kind: "post", platform: "x", content: draftContent() }, NOW);
    const d = withdrawEvidence(draft, { postIds: new Set([postUuid(1)]), handles: new Set() });
    if (d.snapshot.kind !== "draft") throw new Error("kind changed");
    expect(d.withdrawn).toBe(1);
    expect(d.snapshot.draft.evidence.map((e) => e.alias)).toEqual(["P2"]);
    expect(d.snapshot.draft.items[0]).toEqual({ label: "Option 1", body: "Three launch lessons, in order.", notes: "Post on Tuesday", evidence: [] });
    expect(d.snapshot.draft.rationale).toBe("Built on numbered threads that did well and a template request [P2].");
  });

  it("still returns a valid snapshot when every post was withdrawn", () => {
    const research = buildResearchSnapshot({ report: report({ headline: "Launch threads win [P1]", answer: "[P1] [P2] (P3)" }) }, NOW);
    const all = { postIds: new Set([1, 2, 3, 4].map(postUuid)), handles: new Set<string>() };
    const r = withdrawEvidence(research, all);
    expect(r.withdrawn).toBe(3);
    expect(r.snapshot.title).toBe("Launch threads win");
    if (r.snapshot.kind !== "research") throw new Error("kind changed");
    expect(r.snapshot.report.headline).toBe("Launch threads win");
    expect(r.snapshot.report.answer).not.toBe("");

    const creator = withdrawEvidence(buildCreatorReportSnapshot({ report: creatorReport() }, NOW), all);
    if (creator.snapshot.kind !== "creator_report") throw new Error("kind changed");
    expect(creator.snapshot.report.top_posts).toEqual([]);
    expect(creator.snapshot.report.assessment?.what_works).toEqual([]);
    expect(creator.snapshot.report.assessment?.strengths).toEqual([]);
    // An improvement needs no citation and keeps its text.
    expect(creator.snapshot.report.assessment?.improvements).toEqual([{ point: "Post more often", evidence: [] }]);

    const draft = withdrawEvidence(buildDraftSnapshot({ kind: "post", platform: "x", content: draftContent() }, NOW), all);
    for (const shown of [r.snapshot, creator.snapshot, draft.snapshot]) {
      expect(parseSnapshot(JSON.parse(JSON.stringify(shown))), `${shown.kind} snapshot no longer validates`).toEqual(shown);
    }
  });

  it("returns the snapshot untouched when nothing left the library", () => {
    const snapshot = buildResearchSnapshot({ report: report() }, NOW);
    const result = withdrawEvidence(snapshot, { postIds: new Set([postUuid(99)]), handles: new Set(["nobody"]) });
    expect(result.withdrawn).toBe(0);
    expect(result.snapshot).toEqual(snapshot);
  });
});
