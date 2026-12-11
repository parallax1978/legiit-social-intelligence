import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { decodeLibraryCursor, encodeLibraryCursor } from "@/lib/api/cursor";
import {
  isoTime,
  isoTimeOrNull,
  toApiAllowance,
  toApiDraft,
  toApiRun,
  toApiSavedItem,
  toApiSession,
  toApiSessionSummary,
  toApiTopic,
  toApiTopicFollowed,
} from "@/lib/api/mappers";
import {
  AccountSchema,
  AllowanceSchema,
  DraftBodySchema,
  DraftSchema,
  FeedQuerySchema,
  PostsQuerySchema,
  ResearchListQuerySchema,
  RunSchema,
  SavedBodySchema,
  SavedItemSchema,
  SessionSchema,
  SessionSummarySchema,
  TopicFollowedSchema,
  TopicSchema,
} from "@/lib/api/schemas";
import type { MyTopic } from "@/lib/feed/topics";
import type { EvidenceItem } from "@/lib/research/types";
import { RunStatsSchema } from "@/lib/research/types";
import type { DraftView, RunView, SessionView } from "@/lib/research/views";
import type { SavedItemView } from "@/lib/saved/types";

/**
 * From the app's views to the REST API's objects: every mapper's output must match its documented
 * schema exactly (no field more, no field less), timestamps are ISO 8601 UTC, and a saved post is
 * labelled by its class name, never by how a report used it.
 */

/** Parse with the documented schema; zod drops keys it does not know, so equality also proves there are none. */
function expectExactly<S extends z.ZodType>(schema: S, value: unknown): void {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error(`does not match the documented schema: ${parsed.error.message}`);
  expect(parsed.data).toStrictEqual(value);
}

const ID = "6a0c1f8e-2b7d-4c55-9f10-3e2d1c0b9a87";
const ID2 = "0f3e2d1c-0b9a-4876-8543-210fedcba987";

describe("isoTime", () => {
  it("turns database and app timestamps into ISO 8601 UTC", () => {
    expect(isoTime("2026-03-01 09:00:00+00")).toBe("2026-03-01T09:00:00.000Z");
    expect(isoTime("2026-03-01 09:00:00.123456+00")).toBe("2026-03-01T09:00:00.123Z");
    expect(isoTime("2026-03-01T11:00:00+02:00")).toBe("2026-03-01T09:00:00.000Z");
    expect(isoTime("2026-03-01T09:00:00Z")).toBe("2026-03-01T09:00:00.000Z");
    expect(isoTime("2026-03-01T09:00:00.000Z")).toBe("2026-03-01T09:00:00.000Z");
    expect(isoTime("not a time")).toBe("not a time");
    expect(isoTimeOrNull(null)).toBeNull();
    expect(isoTimeOrNull(undefined)).toBeNull();
  });
});

describe("account and topics", () => {
  it("names allowances in snake_case with a label and UTC reset", () => {
    const out = toApiAllowance({ kind: "grades", allowed: true, limit: 5, used: 2, remaining: 3, resetAt: new Date("2026-03-02T00:00:00Z"), message: null });
    expect(out).toEqual({ kind: "creator_reports", label: "Creator reports", limit: 5, used: 2, remaining: 3, reset_at: "2026-03-02T00:00:00.000Z" });
    expectExactly(AllowanceSchema, out);
    const unlimited = toApiAllowance({ kind: "apiResearch", allowed: true, limit: null, used: 0, remaining: null, resetAt: new Date("2026-03-02T00:00:00Z"), message: null });
    expect(unlimited).toMatchObject({ kind: "api_research", limit: null, remaining: null });
    expectExactly(AllowanceSchema, unlimited);
    expectExactly(AccountSchema, { email: "a@example.test", name: null, email_confirmed: true, scopes: ["read"], allowances: [out], rate_limit: null });
  });

  it("maps followed topics", () => {
    const topic: MyTopic = { id: ID, slug: "saas-pricing", name: "SaaS pricing", description: null, status: "ready", findings: 4, addedBy: "manual", followedAt: "2026-03-01 09:00:00+00" };
    const out = toApiTopic(topic);
    expect(out).toEqual({ id: ID, slug: "saas-pricing", name: "SaaS pricing", description: null, status: "ready", findings: 4, added_by: "manual", followed_at: "2026-03-01T09:00:00.000Z" });
    expectExactly(TopicSchema, out);
    expectExactly(TopicFollowedSchema, toApiTopicFollowed({ topic, alreadyFollowing: true, research: "recent" }));
  });
});

describe("research", () => {
  const run: RunView = {
    id: ID,
    sessionId: ID2,
    question: "Which pricing page posts work?",
    depth: "standard",
    status: "running",
    phase: "searching",
    round: 1,
    progress: [{ key: "plan", label: "Understanding your question", status: "done", detail: null, at: "2026-03-01T09:00:01.000Z" }],
    stats: RunStatsSchema.parse({}),
    brief: { objective: "Find pricing page posts", mode: "discover_content", topic: { name: "SaaS pricing", description: "Plans and prices." }, window_days: 30, assumptions: [] },
    report: null,
    quality: null,
    error: null,
    createdAt: "2026-03-01 09:00:00+00",
    startedAt: "2026-03-01T09:00:01Z",
    completedAt: null,
  };

  it("maps an investigation", () => {
    const out = toApiRun(run);
    expect(out).toMatchObject({ id: ID, session_id: ID2, status: "running", phase: "searching", created_at: "2026-03-01T09:00:00.000Z", started_at: "2026-03-01T09:00:01.000Z", completed_at: null, report: null });
    expectExactly(RunSchema, out);
  });

  it("maps conversations, their messages and drafts", () => {
    const draft: DraftView = { id: ID2, sessionId: ID, kind: "hooks", platform: "x", title: "Hooks", status: "pending", content: null, createdAt: "2026-03-01T10:00:00Z" };
    expectExactly(DraftSchema, toApiDraft(draft));
    const session: SessionView = {
      id: ID2,
      title: "Pricing pages",
      isSaved: false,
      status: "active",
      origin: "extension",
      createdAt: "2026-03-01T09:00:00Z",
      messages: [
        { id: ID, role: "user", kind: "question", text: "Which pricing page posts work?", status: "pending", runId: ID, answer: null, draft: null, createdAt: "2026-03-01T09:00:00Z" },
        { id: ID2, role: "assistant", kind: "content", text: "Hooks", status: "complete", runId: null, answer: null, draft, createdAt: "2026-03-01T10:00:00Z" },
      ],
      runs: [run],
      busy: { runId: ID, messageId: null },
    };
    const out = toApiSession(session);
    expect(out.busy).toEqual({ run_id: ID, message_id: null });
    expect(out.messages[0]).toMatchObject({ run_id: ID, created_at: "2026-03-01T09:00:00.000Z" });
    expectExactly(SessionSchema, out);
    const summary = toApiSessionSummary({
      id: ID2,
      title: "Pricing pages",
      isSaved: true,
      status: "active",
      preview: "Which pricing…",
      lastRun: { id: ID, status: "complete", phase: "done" },
      lastMessageAt: "2026-03-01T10:00:00Z",
      createdAt: "2026-03-01T09:00:00Z",
    });
    expect(summary).toMatchObject({ is_saved: true, last_run: { id: ID, status: "complete", phase: "done" } });
    expectExactly(SessionSummarySchema, summary);
  });
});

function evidence(over: Partial<EvidenceItem> = {}): EvidenceItem {
  return {
    alias: "P1",
    post_id: ID,
    platform: "x",
    platform_post_id: "1890000000000000000",
    url: "https://x.com/someone/status/1890000000000000000",
    handle: "someone",
    display_name: null,
    followers: 4_000,
    text: "A post",
    post_type: "original",
    media_type: "none",
    posted_at: "2026-03-01T09:00:00.000Z",
    observed_at: "2026-03-02T09:00:00.000Z",
    metrics: { views: 50_000, likes: 800, replies: 20, reposts: 10, quotes: 2, bookmarks: 30 },
    classification: "verified_outlier",
    score: 90,
    performance: "About 8 times this creator's usual results.",
    facts: {
      age_hours: 24,
      engagement_rate: 0.02,
      follower_reach: 12.5,
      baseline_median_views: 6_000,
      baseline_sample: 20,
      baseline_reliability: "reliable",
      outlier_ratio: 8.3,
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

describe("saved items", () => {
  const base = { id: ID, note: null, tags: ["hooks"], source: "extension" as const, savedAt: "2026-03-03 08:00:00+00" };

  it("labels a saved post by its class name, never by its role in a report", () => {
    const item: SavedItemView = {
      ...base,
      kind: "post",
      post: { state: "available", postId: ID2, url: "https://x.com/someone/status/1890000000000000000", evidence: evidence({ role: "discussion" }), classLabel: "Breakout", proven: true, observedAt: "2026-03-02T09:00:00Z" },
    };
    const out = toApiSavedItem(item);
    expect(out).toMatchObject({ kind: "post", saved_at: "2026-03-03T08:00:00.000Z", source: "extension", post: { state: "available", class_label: "Breakout", proven: true, observed_at: "2026-03-02T09:00:00.000Z" } });
    expectExactly(SavedItemSchema, out);
    const odd = toApiSavedItem({ ...item, post: { ...item.post, classLabel: "Something new" } as typeof item.post });
    expect(odd).toMatchObject({ post: { class_label: "Low reach" } });
  });

  it("maps every other saved state", () => {
    const items: SavedItemView[] = [
      { ...base, kind: "post", post: { state: "measuring", postId: ID2, url: "https://x.com/a/status/1", handle: "a", displayName: null, text: "Hello", postedAt: "2026-03-01T09:00:00Z", message: "We're measuring this post." } },
      { ...base, kind: "post", post: { state: "unavailable", postId: null, message: "This post is no longer available." } },
      { ...base, kind: "finding", finding: { state: "unavailable", findingId: null, message: "This finding was withdrawn." } },
      { ...base, kind: "finding", finding: { state: "no_longer_current", findingId: ID2, title: "Old idea", kind: "opportunity", topic: null, message: "No longer current." } },
      { ...base, kind: "research", research: { state: "available", sessionId: ID2, title: "Pricing", status: "active", lastRun: null, lastMessageAt: "2026-03-01T09:00:00Z" } },
      { ...base, kind: "research", research: { state: "unavailable", sessionId: null, message: "Deleted." } },
      { ...base, kind: "draft", draft: { state: "available", draftId: ID2, sessionId: null, title: "Hooks", kind: "hooks", platform: null, status: "ready", createdAt: "2026-03-01T09:00:00Z" } },
      { ...base, kind: "draft", draft: { state: "unavailable", draftId: null, message: "Deleted." } },
    ];
    for (const item of items) expectExactly(SavedItemSchema, toApiSavedItem(item));
  });
});

describe("request schemas", () => {
  it("reads list filters from the query string", () => {
    expect(FeedQuerySchema.parse({ kind: "trend,opportunity", limit: "100", since: "2026-03-01T00:00:00Z" })).toMatchObject({ kind: ["trend", "opportunity"], limit: 100, since: new Date("2026-03-01T00:00:00Z") });
    expect(FeedQuerySchema.safeParse({ limit: "101" }).success).toBe(false);
    expect(FeedQuerySchema.safeParse({ kind: "nonsense" }).success).toBe(false);
    expect(PostsQuerySchema.parse({ class: "breakout,emerging" })).toMatchObject({ class: ["breakout", "emerging"] });
    expect(PostsQuerySchema.safeParse({ class: "low_reach" }).success).toBe(false);
    expect(PostsQuerySchema.safeParse({ limit: "51" }).success).toBe(false);
    expect(ResearchListQuerySchema.parse({ saved: "true" })).toMatchObject({ saved: true });
    expect(ResearchListQuerySchema.parse({ saved: "false" })).toMatchObject({ saved: false });
    expect(ResearchListQuerySchema.safeParse({ saved: "yes please" }).success).toBe(false);
  });

  it("asks for exactly one thing to save and one thing to write from", () => {
    expect(SavedBodySchema.safeParse({ post_url: "https://x.com/a/status/1", note: "Good" }).success).toBe(true);
    expect(SavedBodySchema.safeParse({ note: "Nothing to save" }).success).toBe(false);
    expect(SavedBodySchema.safeParse({ post_id: ID, finding_id: ID2 }).success).toBe(false);
    expect(DraftBodySchema.safeParse({ session_id: ID, kind: "hooks" }).success).toBe(true);
    expect(DraftBodySchema.safeParse({ kind: "hooks" }).success).toBe(false);
    expect(DraftBodySchema.safeParse({ session_id: ID, finding_id: ID2, kind: "hooks" }).success).toBe(false);
    expect(DraftBodySchema.safeParse({ session_id: ID, kind: "hooks", count: 0 }).success).toBe(false);
  });
});

describe("library cursors", () => {
  it("round-trips and refuses anything that is not ours", () => {
    const cursor = encodeLibraryCursor({ score: 72.5, id: ID });
    expect(decodeLibraryCursor(cursor)).toEqual({ score: 72.5, id: ID });
    for (const bad of ["", "abc", Buffer.from("{}").toString("base64url"), Buffer.from(JSON.stringify({ v: 1, s: "x", i: ID })).toString("base64url"), Buffer.from(JSON.stringify({ v: 1, s: 5, i: "1; drop" })).toString("base64url")]) {
      expect(decodeLibraryCursor(bad), bad).toBeNull();
    }
  });
});
