import { describe, expect, it } from "vitest";
import type { CreatorReportView } from "@/lib/creators/types";
import type { Finding } from "@/lib/feed/types";
import { clip, creatorReportOut, creatorReportSummary, draftOut, draftSummary, feedOut, postOut, reportOut, runOut, runSummary, savedOut, savedSummary, searchOut, sessionOut, sessionSummary, usageOut } from "@/lib/mcp/format";
import type { EvidenceItem, Report } from "@/lib/research/types";
import type { DraftView, RunView, SessionView } from "@/lib/research/views";
import type { SavedItemView } from "@/lib/saved/types";

const BANNED = /\b(grok|xai|x\.ai|prompts?|tokens?|jobs?|queues?|workers?|pipelines?|schemas?|provider|ingest|corpus|outliers?|baselines?|qualified|unqualified|real-time|guaranteed|verified)\b/i;
/** Internal field names that must never reach a customer. */
const INTERNAL_KEYS = /"(baseline_[a-z_]+|outlier_ratio|niche_percentile|follower_reach|observed_velocity|verified_outlier|role|alias|evidence_kind|classification|performance_score)"/;

function evidence(over: Partial<EvidenceItem> = {}, n = 1): EvidenceItem {
  return {
    alias: `P${n}`,
    post_id: `00000000-0000-4000-8000-00000000000${n}`,
    platform: "x",
    platform_post_id: `18${n}0000000000000000`,
    url: `https://x.com/maker${n}/status/18${n}0000000000000000`,
    handle: `maker${n}`,
    display_name: `Maker ${n}`,
    followers: 12_000,
    text: "A".repeat(400),
    post_type: "original",
    media_type: "image",
    posted_at: "2026-12-01T10:00:00.000Z",
    observed_at: "2026-12-02T10:00:00.000Z",
    metrics: { views: 250_000, likes: 4_000, replies: null, reposts: 300, quotes: null, bookmarks: 900 },
    classification: "verified_outlier",
    score: 97,
    performance: "250,000 views — about 12× this creator's usual 20,000 views.",
    facts: {
      age_hours: 24,
      engagement_rate: 0.02,
      follower_reach: 20.8,
      baseline_median_views: 20_000,
      baseline_sample: 30,
      baseline_reliability: "reliable",
      outlier_ratio: 12.5,
      niche_percentile: 0.99,
      observed_velocity: null,
      observation_count: 2,
    },
    flags: { typical_for_account: false, large_account_unverified: false, still_growing: true, exceptional: true, small_account: false, views_unavailable: false, weak_engagement: false },
    relevance: 0.9,
    role: "example",
    analysis: { hook: "A bold claim", hook_type: "claim", format: "image", angle: "contrarian" },
    evidence_kind: "provider_reported",
    ...over,
  };
}

function report(items: EvidenceItem[]): Report {
  return {
    version: 1,
    headline: "Specific numbers in the first line are working",
    answer: "Posts that open with a number did best [P1].",
    confidence: "moderate",
    key_findings: [{ title: "Numbers first", detail: "Seen in [P1].", evidence: ["P1"] }],
    patterns: [{ name: "Number hook", kind: "hook", observed: "Opens with a figure", interpretation: "It may stop the scroll", evidence: ["P1"], independent_creators: 3, strength: "repeated" }],
    trends: [{ name: "Short videos", status: "emerging_signal", description: "More short videos", basis: "Three creators in a week", evidence: ["P1"], independent_creators: 3 }],
    audience: [{ insight: "They want templates", kind: "desire", evidence: ["P1"] }],
    debates: [],
    opportunities: [{ title: "Your own numbers", topic: "Pricing", hook: "We doubled", format: "Single post", audience: "Founders", why: "[P1]", original_angle: "Your data", evidence: ["P1"] }],
    creators: [{ handle: "maker1", why: "Consistent", evidence: ["P1"] }],
    limitations: ["A sample of what we found."],
    followups: ["What about LinkedIn?"],
    evidence: items,
    window: { from: "2026-11-01T00:00:00.000Z", to: "2026-12-10T00:00:00.000Z" },
    generated_at: "2026-12-10T00:00:00.000Z",
  };
}

function run(over: Partial<RunView> = {}): RunView {
  return {
    id: "run-1",
    sessionId: "session-1",
    question: "What works for founders?",
    depth: "standard",
    status: "complete",
    phase: "done",
    round: 2,
    progress: [{ key: "search", label: "Searching X from 4 angles", status: "done", detail: null, at: "2026-12-10T00:00:00.000Z" }],
    stats: {
      searches: 4,
      searches_reused: 1,
      posts_seen: 80,
      posts_new: 60,
      from_library: 20,
      relevant: 30,
      rejected_off_topic: 10,
      rejected_integrity: 1,
      breakouts: 3,
      high_performers: 4,
      emerging: 2,
      discussions: 8,
      proven: 6,
      proven_creators: 5,
      creators: 12,
      baselines: 9,
      rounds: 2,
    },
    brief: null,
    report: report(Array.from({ length: 10 }, (_, i) => evidence({}, i + 1))),
    quality: { sufficient: true, reasons: [], limitations: [] },
    error: null,
    createdAt: "2026-12-10T00:00:00.000Z",
    startedAt: "2026-12-10T00:00:01.000Z",
    completedAt: "2026-12-10T00:03:00.000Z",
    ...over,
  };
}

function expectCustomerSafe(value: unknown, summary?: string): void {
  const json = JSON.stringify(value);
  expect(json).not.toMatch(INTERNAL_KEYS);
  if (summary !== undefined) expect(summary).not.toMatch(BANNED);
}

describe("posts", () => {
  it("keeps unobserved numbers as null, names the class in customer words and clips long text in the summary", () => {
    const out = postOut(evidence(), "summary");
    expect(out.metrics).toEqual({ views: 250_000, likes: 4_000, replies: null, reposts: 300, quotes: null, bookmarks: 900 });
    expect(out).toMatchObject({ class: "breakout", class_label: "Breakout", counts_as_proof: true, numbers_observed_at: "2026-12-02T10:00:00.000Z" });
    expect(Array.from(out.text).length).toBe(280);
    expect(out.text.endsWith("…")).toBe(true);
    expect(out).not.toHaveProperty("ref");
    expect(out).not.toHaveProperty("measures");
    expectCustomerSafe(out);
  });

  it("adds the measures, plain notes and the interpretation in full", () => {
    const out = postOut(evidence(), "full", { withRef: true });
    expect(out.ref).toBe("P1");
    expect(out.text.length).toBe(400);
    expect(out.measures).toMatchObject({ creator_usual_views: 20_000, times_creator_usual: 12.5, views_per_hour: null, subject_percentile: 0.99 });
    expect(out.notes).toEqual(["Exceptional even for this creator.", "Still gaining views when we last looked, so the final numbers may be higher."]);
    expect(out.interpretation).toEqual({ hook: "A bold claim", hook_type: "claim", format: "image", angle: "contrarian" });
    expectCustomerSafe(out);
    for (const note of out.notes ?? []) expect(note).not.toMatch(BANNED);
  });

  it("never calls a Low reach or an ordinary post proof", () => {
    expect(postOut(evidence({ classification: "unqualified", role: "discussion" }), "summary")).toMatchObject({ class: "low_reach", class_label: "Low reach", counts_as_proof: false });
    expect(postOut(evidence({ classification: "high_performer", role: "discussion" }), "summary")).toMatchObject({ class: "high_performer", counts_as_proof: false });
    expect(postOut(evidence({ classification: "emerging", role: "emerging" }), "summary")).toMatchObject({ class: "emerging", counts_as_proof: false });
  });

  it("summarises a search", () => {
    const { data, summary } = searchOut([evidence(), evidence({ classification: "discussion", role: "discussion" }, 2)], "cursor-1", "summary");
    expect(data).toMatchObject({ count: 2, next_cursor: "cursor-1" });
    expect(summary).toMatch(/^We found 2 measured posts, strongest first; 1 counts as proof/);
    expect(summary).toMatch(/next_cursor/);
    expect(searchOut([], null, "summary").summary).toMatch(/^We found no measured posts/);
    expectCustomerSafe(data, summary);
  });
});

describe("research", () => {
  it("returns the essentials of a report by default and says what was left out", () => {
    const out = reportOut(run().report as Report, "summary");
    expect(out).toMatchObject({ headline: expect.any(String), answer: expect.any(String), confidence: "moderate" });
    expect((out.evidence as unknown[]).length).toBe(8);
    expect(out.left_out).toEqual(["audience (1)", "creators (1)", "2 more cited posts"]);
    expect(out).not.toHaveProperty("audience");
    expect((out.patterns as Record<string, unknown>[])[0]).not.toHaveProperty("interpretation");
    expectCustomerSafe(out);
  });

  it("returns the whole report with detail full", () => {
    const out = reportOut(run().report as Report, "full");
    expect((out.evidence as unknown[]).length).toBe(10);
    expect(out).toHaveProperty("audience");
    expect(out).toHaveProperty("debates");
    expect(out).not.toHaveProperty("left_out");
    expectCustomerSafe(out);
  });

  it("describes a run in customer words at every status", () => {
    const done = runOut(run(), "summary");
    expect(done).toMatchObject({ run_id: "run-1", finished: true, status: "complete", now: null });
    expect(runOut(run({ status: "running", report: null }), "summary")).toMatchObject({ finished: false, now: "Searching X from 4 angles" });
    expect(done.stats).toEqual({ searches: 4, posts_seen: 80, relevant_posts: 30, breakouts: 3, high_performers: 4, emerging: 2, discussions: 8, proven_examples: 6, creators: 12 });
    expect(done).not.toHaveProperty("quality");
    expect(runOut(run(), "full")).toHaveProperty("quality");
    expectCustomerSafe(done);

    const statuses: RunView["status"][] = ["queued", "running", "complete", "partial", "failed", "cancelled"];
    for (const status of statuses) {
      const view = run({
        status,
        report: status === "complete" || status === "partial" ? run().report : null,
        error: status === "failed" ? { code: "failed", message: "This research could not be completed." } : null,
      });
      const summary = runSummary(view);
      expect(summary.length, status).toBeGreaterThan(0);
      expect(summary, status).not.toMatch(BANNED);
      expect(runOut(view, "summary").finished).toBe(!["queued", "running"].includes(status));
    }
    expect(runSummary(run({ status: "running", report: null }))).toMatch(/get_research/);
    expect(runSummary(run())).toMatch(/^Specific numbers in the first line are working/);
  });

  it("shows the latest exchange of a conversation and its reply", () => {
    const session: SessionView = {
      id: "session-1",
      title: "Founders",
      isSaved: false,
      status: "active",
      origin: "mcp",
      createdAt: "2026-12-10T00:00:00.000Z",
      runs: [run()],
      busy: null,
      messages: [
        { id: "m1", role: "user", kind: "question", text: "What works?", status: "complete", runId: "run-1", answer: null, draft: null, createdAt: "2026-12-10T00:00:00.000Z" },
        { id: "m2", role: "assistant", kind: "report", text: "Report ready", status: "complete", runId: "run-1", answer: null, draft: null, createdAt: "2026-12-10T00:03:00.000Z" },
        { id: "m3", role: "user", kind: "question", text: "And hooks?", status: "complete", runId: null, answer: null, draft: null, createdAt: "2026-12-10T00:04:00.000Z" },
        {
          id: "m4",
          role: "assistant",
          kind: "answer",
          text: "Numbers first.",
          status: "complete",
          runId: null,
          answer: { text: "Open with a number [P1].", evidence: [evidence()], from_existing_evidence: true, followups: [] },
          draft: null,
          createdAt: "2026-12-10T00:05:00.000Z",
        },
      ],
    };
    const out = sessionOut(session, "summary");
    expect(out).toMatchObject({ session_id: "session-1", finished: true, working_on: null });
    expect((out.latest_exchange as Record<string, unknown>[]).map((m) => m.message_id)).toEqual(["m3", "m4"]);
    expect(out).not.toHaveProperty("messages");
    expect(sessionSummary(session)).toBe("Open with a number [P1].");
    expect(sessionSummary({ ...session, busy: { runId: null, messageId: "m3" } })).toMatch(/Still working/);
    expect(sessionOut(session, "full")).toHaveProperty("messages");
    expectCustomerSafe(out);
  });
});

describe("findings, drafts, creator reports, saved items and usage", () => {
  const finding: Finding = {
    id: "f1",
    kind: "opportunity",
    topic: { id: "t1", slug: "saas-pricing", name: "SaaS pricing" },
    title: "Show the starting price",
    summary: "Founders respond to a real starting price.",
    body: { kind: "opportunity", topic: "Pricing", hook: "Your pricing page hides the number", format: "Single post", audience: "Founders", why: "[P1]", original_angle: "Your own page", evidence: [evidence(), evidence({}, 2), evidence({}, 3), evidence({}, 4)] },
    evidenceLevel: "demonstrated",
    independentCreators: 4,
    evidenceCount: 4,
    score: 60,
    firstSeenAt: "2026-12-01T00:00:00.000Z",
    lastConfirmedAt: "2026-12-09T00:00:00.000Z",
    seen: false,
    saved: true,
  };

  it("lists findings with their interpretation apart from the posts behind them", () => {
    const { data, summary } = feedOut([finding], null, "summary");
    const first = (data.findings as Record<string, unknown>[])[0];
    expect(first).toMatchObject({ finding_id: "f1", kind_label: "Idea for you", evidence_level: "demonstrated", posts_behind_it: 4, posts_not_shown: 1, saved: true });
    expect(first.details).toMatchObject({ hook: "Your pricing page hides the number", original_angle: "Your own page" });
    expect(first.details).not.toHaveProperty("evidence");
    expect(summary).toMatch(/Idea for you: Show the starting price \(SaaS pricing\)/);
    expect(feedOut([], null, "summary").summary).toMatch(/No current findings/);
    expectCustomerSafe(data, summary);
  });

  it("returns drafts whole, with a status a client can wait on", () => {
    const ready: DraftView = {
      id: "d1",
      sessionId: "session-1",
      kind: "hooks",
      platform: "linkedin",
      title: "Hooks",
      status: "ready",
      content: { items: [{ label: "Option 1", body: "B".repeat(900), notes: null, evidence: ["P1"] }], rationale: "Built on [P1].", evidence: [evidence()] },
      createdAt: "2026-12-10T00:00:00.000Z",
    };
    const out = draftOut(ready, "summary");
    expect(out).toMatchObject({ draft_id: "d1", finished: true, platform_label: "LinkedIn" });
    expect(((out.items as Record<string, string>[])[0].body as string).length).toBe(900);
    expect(draftSummary(ready)).toMatch(/^Hooks: 1 item ready/);
    const pending = { ...ready, status: "pending" as const, content: null };
    expect(draftOut(pending, "summary")).toMatchObject({ finished: false });
    expect(draftSummary(pending)).toMatch(/get_draft/);
    const failed = { ...ready, status: "failed" as const, content: null };
    expect(draftOut(failed, "summary")).toMatchObject({ finished: true, error: { code: "failed" } });
    expectCustomerSafe(out, draftSummary(ready));
  });

  it("summarises a creator report and keeps the bio for the full form", () => {
    const view: CreatorReportView = {
      id: "c1",
      handle: "maker1",
      status: "complete",
      stage: null,
      createdAt: "2026-12-10T00:00:00.000Z",
      completedAt: "2026-12-10T00:01:00.000Z",
      error: null,
      report: {
        version: 1,
        handle: "maker1",
        profile: { handle: "maker1", display_name: "Maker", bio: "I build things", followers: 12_000, following: 300, followers_observed_at: "2026-12-10T00:00:00.000Z", url: "https://x.com/maker1" },
        grade: "B",
        score: 71.4,
        grade_reason: null,
        dimensions: [{ key: "reach", label: "Reach", weight: 0.3, measured: true, value: 1.2, score: 70, explanation: "Typical posts reach about 1.2× the followers." }],
        stats: {
          window_days: 60,
          posts_read: 40,
          posts_measured: 32,
          posts_settled: 30,
          posts_without_views: 2,
          originals_share: 0.8,
          median_views: 14_000,
          best_views: 250_000,
          median_engagement_rate: 0.02,
          breakout_count: 2,
          high_performer_count: 3,
          emerging_count: 1,
          posts_per_week: 5,
          consistency: 0.6,
          follower_count: 12_000,
          followers_observed_at: "2026-12-10T00:00:00.000Z",
          follower_change: null,
          follower_change_note: "Only one follower count observed so far.",
          reach_per_follower: 1.2,
          top_formats: [{ media_type: "image", count: 3 }],
          usual: { reliability: "reliable", sample_size: 30, median_views: 14_000, window_days: 60, computed_at: "2026-12-10T00:00:00.000Z" },
        },
        top_posts: [evidence(), evidence({}, 2), evidence({}, 3), evidence({}, 4)],
        assessment: { headline: "Strong hooks, uneven rhythm", summary: "Good.", what_works: [], strengths: [], improvements: [], themes: [], recommendations: ["Post more video"] },
        limitations: ["Based on public posts we could read, not the account's private analytics."],
        observed_at: "2026-12-10T00:00:00.000Z",
        generated_at: "2026-12-10T00:01:00.000Z",
      },
    };
    const summary = creatorReportSummary(view);
    expect(summary).toBe("@maker1: Grade B (71/100). Strong hooks, uneven rhythm. Based on 32 measured posts from the last 60 days.");
    const out = creatorReportOut(view, "summary");
    const r = out.report as Record<string, unknown>;
    expect(r).toMatchObject({ grade: "B", top_posts_not_shown: 1 });
    expect(r.profile).not.toHaveProperty("bio");
    expect(r.stats).not.toHaveProperty("usual_results");
    const full = creatorReportOut(view, "full").report as Record<string, Record<string, unknown>>;
    expect(full.profile.bio).toBe("I build things");
    expect(full.stats.usual_results).toMatchObject({ based_on_posts: 30, median_views: 14_000 });
    expectCustomerSafe(out, summary);
    expectCustomerSafe(creatorReportOut(view, "full"));
    expect(creatorReportSummary({ ...view, status: "running", stage: "Reading recent posts", report: null })).toMatch(/get_creator_report/);
  });

  it("labels a saved post by its own class name, Low reach included", () => {
    const item: SavedItemView = {
      id: "s1",
      kind: "post",
      note: "for later",
      tags: ["ideas"],
      source: "mcp",
      savedAt: "2026-12-10T00:00:00.000Z",
      post: { state: "available", postId: "p1", url: "https://x.com/a/status/1", evidence: evidence({ classification: "unqualified", role: "discussion" }), classLabel: "Low reach", proven: false, observedAt: null },
    };
    const out = savedOut(item);
    expect(out).toMatchObject({ saved_item_id: "s1", kind: "post", state: "available", post: { class: "low_reach", class_label: "Low reach", counts_as_proof: false } });
    expect(savedSummary(item)).toBe("Saved the post by @maker1 (Low reach) to your library.");
    expectCustomerSafe(out, savedSummary(item));
  });

  it("reports what is left today, null meaning no daily limit", () => {
    const resetAt = new Date("2026-12-11T00:00:00.000Z");
    const { data, summary } = usageOut(
      [
        { kind: "research", limit: 10, used: 3, remaining: 7, resetAt },
        { kind: "deepResearch", limit: 2, used: 0, remaining: 2, resetAt },
        { kind: "followUps", limit: null, used: 4, remaining: null, resetAt },
        { kind: "grades", limit: 5, used: 5, remaining: 0, resetAt },
        { kind: "drafts", limit: 20, used: 1, remaining: 19, resetAt },
        { kind: "apiResearch", limit: 10, used: 3, remaining: 7, resetAt },
      ],
      { limit: 40, used: 2, remaining: 38, resetAt },
      { limit: 60, remaining: 59, resetAt: new Date("2026-12-10T12:01:00.000Z") },
    );
    expect(data.today).toMatchObject({
      research_runs: { limit: 10, used: 3, remaining: 7 },
      follow_ups: { limit: null, remaining: null },
      creator_reports: { remaining: 0 },
      reads_of_unmeasured_posts: { limit: 40, used: 2, remaining: 38 },
      api_and_mcp_research_runs: { remaining: 7 },
    });
    expect(data).toMatchObject({ daily_allowances_reset_at: "2026-12-11T00:00:00.000Z", requests_this_minute: { limit: 60, remaining: 59 } });
    expect(summary).toMatch(/Follow-ups: no daily limit/);
    expect(summary).toMatch(/Creator reports: 0 of 5 left/);
    expect(summary).not.toMatch(BANNED);
  });

  it("clips by characters, not code units", () => {
    expect(clip("short", 10)).toBe("short");
    expect(clip("😀😀😀😀😀", 3)).toBe("😀😀…");
  });
});
